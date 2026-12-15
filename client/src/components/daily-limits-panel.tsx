import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Gauge } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { formatTokens, platformColors } from '@/lib/routing'
import { useI18n } from '@/i18n'

// Today's usage against each provider's free allowance (fork addition, served
// by GET /api/daily-limits). It is independent of the page's range toggle: a
// daily quota is always "since the provider's last reset".

interface DailyLimitModel {
  modelId: string
  displayName: string
  requestsToday: number
  requestLimit: number | null
  tokensToday: number
  neuronsToday: number | null
  trialTokensUsed: number | null
  trialTokenLimit: number | null
}

interface DailyLimitProvider {
  platform: string
  resetsAt: string
  requestsToday: number
  tokensToday: number
  pool: { metric: 'requests' | 'neurons' | 'credits'; used: number; limit: number } | null
  models: DailyLimitModel[]
}

interface DailyLimitsResponse {
  generatedAt: string
  totals: { requestsToday: number; tokensToday: number }
  providers: DailyLimitProvider[]
}

function barColor(ratio: number): string {
  if (ratio >= 0.9) return 'bg-red-500'
  if (ratio >= 0.7) return 'bg-amber-500'
  return 'bg-emerald-500'
}

function Meter({ used, limit, format }: { used: number; limit: number; format: (n: number) => string }) {
  const ratio = limit > 0 ? Math.min(1, used / limit) : 0
  return (
    <div className="flex items-center gap-2 min-w-0">
      <div
        className="h-1.5 w-20 sm:w-28 rounded-full bg-muted overflow-hidden flex-shrink-0"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={Math.min(used, limit)}
      >
        <div className={`h-full ${barColor(ratio)}`} style={{ width: `${ratio * 100}%` }} />
      </div>
      <span className="text-xs tabular-nums whitespace-nowrap">
        <span className="font-medium text-foreground">{format(used)}</span>
        <span className="text-muted-foreground"> / {format(limit)}</span>
      </span>
    </div>
  )
}

function resetIn(resetsAt: string, now: number): { hours: number; minutes: number } {
  const ms = Math.max(0, new Date(resetsAt).getTime() - now)
  return { hours: Math.floor(ms / 3_600_000), minutes: Math.floor((ms % 3_600_000) / 60_000) }
}

function hasActivity(m: DailyLimitModel): boolean {
  return m.requestsToday > 0 || (m.trialTokensUsed ?? 0) > 0 || (m.neuronsToday ?? 0) > 0
}

function ProviderBlock({ provider, now }: { provider: DailyLimitProvider; now: number }) {
  const { t } = useI18n()
  const [showAll, setShowAll] = useState(false)
  const count = (n: number) => n.toLocaleString()
  const active = provider.models.filter(hasActivity)
  const rows = showAll ? provider.models : active
  const hidden = provider.models.length - active.length
  const reset = resetIn(provider.resetsAt, now)
  const isCloudflare = provider.models.some(m => m.neuronsToday !== null)
  const hasTrial = provider.models.some(m => m.trialTokenLimit !== null)

  return (
    <div className="py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="size-2 rounded-full flex-shrink-0"
            style={{ backgroundColor: platformColors[provider.platform] ?? '#94a3b8' }}
          />
          <span className="text-sm font-medium">{provider.platform}</span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {t('analytics.dailyLimits.providerToday', {
              requests: count(provider.requestsToday),
              tokens: formatTokens(provider.tokensToday),
            })}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {provider.pool ? (
            <>
              <span className="text-xs text-muted-foreground">
                {provider.pool.metric === 'neurons'
                  ? t('analytics.dailyLimits.poolNeurons')
                  : provider.pool.metric === 'credits'
                    ? t('analytics.dailyLimits.poolCredits')
                    : t('analytics.dailyLimits.poolRequests')}
              </span>
              <Meter used={provider.pool.used} limit={provider.pool.limit} format={count} />
            </>
          ) : (
            <span className="text-xs text-muted-foreground">
              {hasTrial ? t('analytics.dailyLimits.trialPerModel') : t('analytics.dailyLimits.limitPerModel')}
            </span>
          )}
          {!hasTrial && (
            <span className="text-xs text-muted-foreground tabular-nums">
              {reset.hours >= 48
                ? t('analytics.dailyLimits.resetInDays', { days: Math.floor(reset.hours / 24) })
                : t('analytics.dailyLimits.resetIn', { hours: reset.hours, minutes: reset.minutes })}
            </span>
          )}
        </div>
      </div>

      {rows.length > 0 && (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-xs text-muted-foreground text-left">
                <th className="font-normal pb-1.5 pr-3">{t('common.model')}</th>
                <th className="font-normal pb-1.5 pr-3">{t('analytics.dailyLimits.requestsToday')}</th>
                <th className="font-normal pb-1.5 pr-3 text-right">{t('analytics.dailyLimits.tokensToday')}</th>
                {isCloudflare && (
                  <th className="font-normal pb-1.5 pr-3 text-right">{t('analytics.dailyLimits.neuronsToday')}</th>
                )}
                {hasTrial && <th className="font-normal pb-1.5">{t('analytics.dailyLimits.trialTokens')}</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map(m => (
                <tr key={m.modelId} className="border-t border-border/60">
                  <td className="py-1.5 pr-3 max-w-[18rem] truncate" title={m.modelId}>{m.displayName}</td>
                  <td className="py-1.5 pr-3">
                    {m.requestLimit ? (
                      <Meter used={m.requestsToday} limit={m.requestLimit} format={count} />
                    ) : (
                      <span className="text-xs tabular-nums">{count(m.requestsToday)}</span>
                    )}
                  </td>
                  <td className="py-1.5 pr-3 text-right text-xs tabular-nums">{formatTokens(m.tokensToday)}</td>
                  {isCloudflare && (
                    <td className="py-1.5 pr-3 text-right text-xs tabular-nums">{count(m.neuronsToday ?? 0)}</td>
                  )}
                  {hasTrial && (
                    <td className="py-1.5">
                      {m.trialTokenLimit ? (
                        <Meter used={m.trialTokensUsed ?? 0} limit={m.trialTokenLimit} format={formatTokens} />
                      ) : '—'}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {hidden > 0 && (
        <button
          type="button"
          onClick={() => setShowAll(v => !v)}
          className="mt-2 text-xs text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
        >
          {showAll
            ? t('analytics.dailyLimits.hideIdle')
            : t('analytics.dailyLimits.showIdle', { count: hidden })}
        </button>
      )}
    </div>
  )
}

// A provider is worth a block when it saw traffic today or has an allowance to
// measure against. Keyless community providers with neither are only named.
function isRelevant(p: DailyLimitProvider): boolean {
  return p.requestsToday > 0 || p.pool !== null
    || p.models.some(m => m.requestLimit !== null || (m.trialTokensUsed ?? 0) > 0)
}

export function DailyLimitsPanel() {
  const { t } = useI18n()
  const { data, isLoading, isError, dataUpdatedAt } = useQuery({
    queryKey: ['daily-limits'],
    queryFn: () => apiFetch<DailyLimitsResponse>('/api/daily-limits'),
    refetchInterval: 30_000,
  })

  const providers = [...(data?.providers ?? [])].sort((a, b) => b.requestsToday - a.requestsToday)
  const shown = providers.filter(isRelevant)
  const quiet = providers.filter(p => !isRelevant(p))

  return (
    <div className="rounded-3xl border bg-card">
      <div className="px-4 py-3 border-b flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-medium">
          <Gauge className="size-4 text-muted-foreground" aria-hidden="true" />
          {t('analytics.dailyLimits.title')}
        </h3>
        {data && (
          <span className="text-xs text-muted-foreground tabular-nums">
            {t('analytics.dailyLimits.totals', {
              requests: data.totals.requestsToday.toLocaleString(),
              tokens: formatTokens(data.totals.tokensToday),
            })}
          </span>
        )}
      </div>
      <div className="p-4">
        {isLoading ? (
          <p className="text-sm text-muted-foreground text-center py-6">{t('common.loading')}</p>
        ) : isError || !data ? (
          <p className="text-sm text-muted-foreground text-center py-6">{t('analytics.dailyLimits.error')}</p>
        ) : data.providers.length === 0 ? (
          <p className="text-sm text-muted-foreground text-center py-6">{t('common.noData')}</p>
        ) : (
          <>
            <div className="divide-y">
              {shown.map(p => (
                <ProviderBlock key={p.platform} provider={p} now={dataUpdatedAt || Date.parse(data.generatedAt)} />
              ))}
            </div>
            {quiet.length > 0 && (
              <p className="mt-4 text-xs text-muted-foreground">
                {t('analytics.dailyLimits.quietProviders', { list: quiet.map(p => p.platform).join(', ') })}
              </p>
            )}
            <p className="mt-2 text-xs text-muted-foreground">{t('analytics.dailyLimits.footnote')}</p>
          </>
        )}
      </div>
    </div>
  )
}
