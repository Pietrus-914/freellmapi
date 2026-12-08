import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { quotaDayStartMs } from '../../routes/daily-limits.js';

let dashToken = '';
let app: Express;

async function get(path: string, token = dashToken) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const body = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body };
}

function insertKey(platform: string) {
  const enc = encrypt(`${platform}-key`);
  getDb().prepare(
    "INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES (?,?,?,?,?,'healthy',1)",
  ).run(platform, 'k', enc.encrypted, enc.iv, enc.authTag);
}

function insertModel(platform: string, modelId: string, rpd: number | null) {
  getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, rpd_limit, monthly_token_budget)
    VALUES (?, ?, ?, 50, 50, 1, ?, '')
  `).run(platform, modelId, modelId.toUpperCase(), rpd);
}

function insertRequest(platform: string, modelId: string, tokens: number, createdAt?: string, status = 'success') {
  const db = getDb();
  if (createdAt) {
    db.prepare(
      'INSERT INTO requests (platform, model_id, status, input_tokens, output_tokens, created_at) VALUES (?,?,?,?,0,?)',
    ).run(platform, modelId, status, tokens, createdAt);
  } else {
    db.prepare(
      'INSERT INTO requests (platform, model_id, status, input_tokens, output_tokens) VALUES (?,?,?,?,0)',
    ).run(platform, modelId, status, tokens);
  }
}

describe('GET /api/daily-limits', () => {
  beforeAll(async () => {
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
    const db = getDb();
    // Seeded catalogue rows would otherwise show up under the platforms below.
    db.prepare('UPDATE models SET enabled = 0').run();
    db.prepare('UPDATE api_keys SET enabled = 0').run();

    insertKey('google');
    insertModel('google', 'dl-gemini-a', 20);
    insertModel('google', 'dl-gemini-b', 20);
    insertRequest('google', 'dl-gemini-a', 100);
    insertRequest('google', 'dl-gemini-a', 50);
    insertRequest('google', 'dl-gemini-a', 999, undefined, 'canceled');
    // Three days ago: outside any provider's quota day.
    insertRequest('google', 'dl-gemini-a', 7000, '2020-01-01 00:00:00');

    insertKey('openrouter');
    insertModel('openrouter', 'dl-x:free', 1000);
    insertModel('openrouter', 'dl-y:free', 1000);
    insertRequest('openrouter', 'dl-x:free', 10);
    insertRequest('openrouter', 'dl-y:free', 10);
    insertRequest('openrouter', 'dl-y:free', 10);

    insertKey('cloudflare');
    insertModel('cloudflare', '@cf/dl/model', null);
    const day = new Date().toISOString().slice(0, 10);
    db.prepare(
      'INSERT INTO cloudflare_neuron_usage (day, account_id, model_id, calls, neurons) VALUES (?,?,?,?,?)',
    ).run(day, 'acct', '@cf/dl/model', 2, 120.4);
    db.prepare(
      'INSERT INTO cloudflare_neuron_usage (day, account_id, model_id, remote_neurons) VALUES (?,?,?,?)',
    ).run(day, 'acct', '', 300);

    insertKey('byteplus');
    insertModel('byteplus', 'dl-seed', null);
    db.prepare(
      "INSERT INTO model_monthly_usage (platform, model_id, month, tokens) VALUES ('byteplus','dl-seed','2026-11',40000), ('byteplus','dl-seed','2026-12',2500)",
    ).run();

    // A platform without an enabled key must not appear.
    insertModel('groq', 'dl-no-key', 100);
  });

  it('requires dashboard auth', async () => {
    expect((await get('/api/daily-limits', '')).status).toBe(401);
  });

  it('reports per-model daily caps and ignores canceled and old requests', async () => {
    const { status, body } = await get('/api/daily-limits');
    expect(status).toBe(200);
    const google = body.providers.find((p: any) => p.platform === 'google');
    expect(google.pool).toBeNull();
    expect(google.requestsToday).toBe(2);
    expect(google.tokensToday).toBe(150);
    const a = google.models.find((m: any) => m.modelId === 'dl-gemini-a');
    expect(a).toMatchObject({ requestsToday: 2, requestLimit: 20, tokensToday: 150, displayName: 'DL-GEMINI-A' });
    const b = google.models.find((m: any) => m.modelId === 'dl-gemini-b');
    expect(b).toMatchObject({ requestsToday: 0, requestLimit: 20 });
    // Busiest model first.
    expect(google.models[0].modelId).toBe('dl-gemini-a');
  });

  it('treats an account-wide request cap as one pool, not one per model', async () => {
    const { body } = await get('/api/daily-limits');
    const or = body.providers.find((p: any) => p.platform === 'openrouter');
    expect(or.pool).toEqual({ metric: 'requests', used: 3, limit: 1000 });
    expect(or.models.every((m: any) => m.requestLimit === null)).toBe(true);
  });

  it('reports Cloudflare neurons, preferring the higher of local and provider counts', async () => {
    const { body } = await get('/api/daily-limits');
    const cf = body.providers.find((p: any) => p.platform === 'cloudflare');
    expect(cf.pool).toEqual({ metric: 'neurons', used: 300, limit: 10000 });
    expect(cf.models.find((m: any) => m.modelId === '@cf/dl/model').neuronsToday).toBe(120);
    expect(cf.models.some((m: any) => m.modelId === '')).toBe(false);
  });

  it('measures one-off trial pools over the model lifetime', async () => {
    const { body } = await get('/api/daily-limits');
    const bp = body.providers.find((p: any) => p.platform === 'byteplus');
    expect(bp.models[0]).toMatchObject({ modelId: 'dl-seed', trialTokensUsed: 42500, trialTokenLimit: 500000 });
  });

  it('lists only platforms with an enabled key and sums the totals', async () => {
    const { body } = await get('/api/daily-limits');
    expect(body.providers.map((p: any) => p.platform)).toEqual(['byteplus', 'cloudflare', 'google', 'openrouter']);
    expect(body.totals).toEqual({ requestsToday: 5, tokensToday: 180 });
  });
});

describe('quotaDayStartMs', () => {
  it('uses UTC midnight by default', () => {
    const now = Date.UTC(2026, 11, 8, 15, 30, 12);
    expect(quotaDayStartMs(undefined, now)).toBe(Date.UTC(2026, 11, 8));
  });

  it('uses the provider zone when one is given', () => {
    // 15:30 UTC on 8 Dec is 07:30 PST (UTC-8): midnight Pacific was 08:00 UTC.
    const now = Date.UTC(2026, 11, 8, 15, 30, 12);
    expect(quotaDayStartMs('America/Los_Angeles', now)).toBe(Date.UTC(2026, 11, 8, 8));
    // 03:00 UTC on 8 Dec is still 7 Dec in Pacific time.
    const early = Date.UTC(2026, 11, 8, 3, 0, 0);
    expect(quotaDayStartMs('America/Los_Angeles', early)).toBe(Date.UTC(2026, 11, 7, 8));
  });
});
