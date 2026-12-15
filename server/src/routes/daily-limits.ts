import { Router } from 'express';
import type { Request, Response } from 'express';
import { getDb } from '../db/index.js';
import { decrypt } from '../lib/crypto.js';
import { fetchElevenLabsCredits, type ElevenLabsCredits } from '../providers/elevenlabs.js';

/**
 * Today's usage against each provider's free allowance (fork addition).
 *
 * The Analytics page answers "what was spent"; the Models page answers "what
 * is the monthly budget". Neither answers the question a free-tier user asks
 * every day: how much of TODAY's allowance is gone, per provider and per
 * model. This endpoint does, from data the router already records:
 *
 *   - requests / tokens today      ← `requests`
 *   - per-model daily request cap  ← `models.rpd_limit`
 *   - Cloudflare neurons today     ← `cloudflare_neuron_usage`
 *   - lifetime tokens per model    ← `model_monthly_usage` (one-off trial pools)
 *
 * It only counts traffic that went through this router. Calls made to a
 * provider from elsewhere with the same key (another app, the catalogue
 * refresh script's daily probe) are invisible here, so `used` is a floor.
 */

export const dailyLimitsRouter = Router();

// Providers whose daily REQUEST cap is one account-wide pool rather than a cap
// per model. Every model row then carries the same `rpd_limit`, and adding the
// rows up would overstate the allowance N times.
const ACCOUNT_WIDE_REQUEST_POOL = new Set(['openrouter']);

// Workers AI: free neurons per account per UTC day.
const CLOUDFLARE_FREE_NEURONS_PER_DAY = 10_000;

// Providers that grant a one-off token allowance per model instead of a
// recurring one. Usage is therefore measured over the model's whole lifetime.
const TRIAL_TOKENS_PER_MODEL: Record<string, number> = { byteplus: 500_000 };

// The quota day rolls over at midnight in the provider's own zone. Google's
// free tier resets at midnight Pacific; the rest reset at 00:00 UTC.
const QUOTA_DAY_ZONE: Record<string, string> = { google: 'America/Los_Angeles' };

/** Epoch ms of the most recent midnight in `timeZone` (UTC when omitted). */
export function quotaDayStartMs(timeZone: string | undefined, now = Date.now()): number {
  if (!timeZone) {
    const d = new Date(now);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(now);
  const num = (type: string) => Number(parts.find(p => p.type === type)?.value ?? 0);
  const sinceMidnightMs = ((num('hour') * 60 + num('minute')) * 60 + num('second')) * 1000;
  return Math.floor(now / 1000) * 1000 - sinceMidnightMs;
}

// `requests.created_at` is SQLite datetime('now'): UTC, 'YYYY-MM-DD HH:MM:SS'.
function sqlUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

interface ModelRow {
  model_id: string;
  display_name: string | null;
  rpd_limit: number | null;
}

interface UsageRow {
  model_id: string;
  requests: number;
  tokens: number;
}

export interface DailyLimitModel {
  modelId: string;
  displayName: string;
  requestsToday: number;
  /** Per-model daily request cap; null when the cap is account-wide or unpublished. */
  requestLimit: number | null;
  tokensToday: number;
  /** Cloudflare only. */
  neuronsToday: number | null;
  /** One-off trial allowance (lifetime), when the provider grants one. */
  trialTokensUsed: number | null;
  trialTokenLimit: number | null;
}

export interface DailyLimitProvider {
  platform: string;
  resetsAt: string;
  requestsToday: number;
  tokensToday: number;
  /** The account-wide daily pool, when the provider has one. */
  pool: { metric: 'requests' | 'neurons' | 'credits'; used: number; limit: number } | null;
  models: DailyLimitModel[];
}

// ElevenLabs reports its own monthly balance, so unlike the rest of this page
// the figure also covers use outside the router. The page polls, hence the cache.
let creditsCache: { at: number; value: ElevenLabsCredits | null } | null = null;
async function elevenLabsCredits(now: number): Promise<ElevenLabsCredits | null> {
  const row = getDb().prepare(
    "SELECT encrypted_key, iv, auth_tag FROM api_keys WHERE platform = 'elevenlabs' AND enabled = 1 ORDER BY id LIMIT 1",
  ).get() as { encrypted_key: string; iv: string; auth_tag: string } | undefined;
  if (!row) return null;
  if (creditsCache && now - creditsCache.at < 60_000) return creditsCache.value;
  let value: ElevenLabsCredits | null = null;
  try { value = await fetchElevenLabsCredits(decrypt(row.encrypted_key, row.iv, row.auth_tag)); } catch { /* unreadable key */ }
  creditsCache = { at: now, value };
  return value;
}

dailyLimitsRouter.get('/', async (_req: Request, res: Response) => {
  const now = Date.now();
  const credits = await elevenLabsCredits(now);
  const db = getDb();

  const platforms = (db.prepare(
    'SELECT DISTINCT platform FROM api_keys WHERE enabled = 1 ORDER BY platform',
  ).all() as { platform: string }[]).map(p => p.platform);

  const modelsStmt = db.prepare(`
    SELECT model_id, MAX(display_name) AS display_name, MAX(rpd_limit) AS rpd_limit
      FROM models WHERE platform = ? AND enabled = 1
     GROUP BY model_id
  `);
  const usageStmt = db.prepare(`
    SELECT model_id, COUNT(*) AS requests,
           COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens
      FROM requests
     WHERE platform = ? AND created_at >= ? AND status <> 'canceled'
     GROUP BY model_id
  `);
  const lifetimeStmt = db.prepare(`
    SELECT model_id, COALESCE(SUM(tokens), 0) AS tokens
      FROM model_monthly_usage WHERE platform = ? GROUP BY model_id
  `);

  const providers: DailyLimitProvider[] = platforms.map(platform => {
    const dayStart = quotaDayStartMs(QUOTA_DAY_ZONE[platform], now);
    const models = modelsStmt.all(platform) as ModelRow[];
    const usage = new Map(
      (usageStmt.all(platform, sqlUtc(dayStart)) as UsageRow[]).map(u => [u.model_id, u]),
    );

    const trialLimit = TRIAL_TOKENS_PER_MODEL[platform] ?? null;
    const lifetime = trialLimit === null
      ? new Map<string, number>()
      : new Map((lifetimeStmt.all(platform) as { model_id: string; tokens: number }[])
        .map(r => [r.model_id, r.tokens]));

    // Cloudflare's own ledger: neurons per model, plus the account total the
    // provider itself reported (stored under an empty model id).
    let neuronsByModel = new Map<string, number>();
    let neuronsUsed = 0;
    if (platform === 'cloudflare') {
      const day = new Date(now).toISOString().slice(0, 10);
      const rows = db.prepare(`
        SELECT model_id, SUM(neurons) AS neurons, MAX(remote_neurons) AS remote
          FROM cloudflare_neuron_usage WHERE day = ? GROUP BY model_id
      `).all(day) as { model_id: string; neurons: number; remote: number | null }[];
      const local = rows.filter(r => r.model_id !== '').reduce((s, r) => s + r.neurons, 0);
      const remote = rows.find(r => r.model_id === '')?.remote ?? 0;
      neuronsByModel = new Map(rows.filter(r => r.model_id !== '').map(r => [r.model_id, r.neurons]));
      neuronsUsed = Math.max(local, remote);
    }

    const accountWide = ACCOUNT_WIDE_REQUEST_POOL.has(platform);
    // A model that served traffic today but has since been disabled still
    // spent quota, so it stays in the list.
    const ids = new Set([...models.map(m => m.model_id), ...usage.keys()]);
    const byId = new Map(models.map(m => [m.model_id, m]));

    const modelRows: DailyLimitModel[] = [...ids].map(id => {
      const m = byId.get(id);
      const u = usage.get(id);
      return {
        modelId: id,
        displayName: m?.display_name ?? id,
        requestsToday: u?.requests ?? 0,
        requestLimit: accountWide ? null : (m?.rpd_limit ?? null),
        tokensToday: u?.tokens ?? 0,
        neuronsToday: platform === 'cloudflare' ? Math.round(neuronsByModel.get(id) ?? 0) : null,
        trialTokensUsed: trialLimit === null ? null : (lifetime.get(id) ?? 0),
        trialTokenLimit: trialLimit,
      };
    }).sort((a, b) =>
      b.requestsToday - a.requestsToday
      || (b.trialTokensUsed ?? 0) - (a.trialTokensUsed ?? 0)
      || a.displayName.localeCompare(b.displayName));

    const requestsToday = modelRows.reduce((s, m) => s + m.requestsToday, 0);
    const tokensToday = modelRows.reduce((s, m) => s + m.tokensToday, 0);

    let pool: DailyLimitProvider['pool'] = null;
    if (platform === 'cloudflare') {
      pool = { metric: 'neurons', used: Math.round(neuronsUsed), limit: CLOUDFLARE_FREE_NEURONS_PER_DAY };
    } else if (platform === 'elevenlabs' && credits) {
      pool = { metric: 'credits', used: credits.used, limit: credits.limit };
    } else if (accountWide) {
      const limit = Math.max(0, ...models.map(m => m.rpd_limit ?? 0));
      if (limit > 0) pool = { metric: 'requests', used: requestsToday, limit };
    }

    return {
      platform,
      resetsAt: (platform === 'elevenlabs' ? credits?.resetsAt : null)
        ?? new Date(dayStart + 24 * 60 * 60 * 1000).toISOString(),
      requestsToday,
      tokensToday,
      pool,
      models: modelRows,
    };
  });

  res.json({
    generatedAt: new Date(now).toISOString(),
    totals: {
      requestsToday: providers.reduce((s, p) => s + p.requestsToday, 0),
      tokensToday: providers.reduce((s, p) => s + p.tokensToday, 0),
    },
    providers,
  });
});
