import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Limit } from '../types'

const limits = atom({ plugin: 'usage-bar', key: 'limits' } as const, [] as Limit[])

const LABELS: Record<string, string> = {
  five_hour: '5-hour',
  seven_day: 'Weekly',
  spend_limit: 'Spend',
}

const label = (kind: string) => LABELS[kind] ?? kind.replace(/_/g, ' ')

const BAR_W = 72
const BAR_H = 6
const BAR_COLS = 12

// A rounded pill: grey track, blue fill, red past 75%.
const pill = (pct: number, isHigh: boolean) => {
  const r = BAR_H / 2
  const fill = pct > 0 ? Math.max(BAR_H, (pct / 100) * BAR_W) : 0
  const color = isHigh ? '#ef4444' : '#3b82f6'
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${BAR_W}" height="${BAR_H}" viewBox="0 0 ${BAR_W} ${BAR_H}">` +
    `<rect width="${BAR_W}" height="${BAR_H}" rx="${r}" fill="#8884"/>` +
    (fill > 0 ? `<rect width="${fill.toFixed(1)}" height="${BAR_H}" rx="${r}" fill="${color}"/>` : '') +
    `</svg>`
}

const resetText = (iso: string | undefined, now: number) => {
  if (!iso) return ''
  const ms = Date.parse(iso) - now
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const mins = Math.round(ms / 60000)
  if (mins < 60) return ` · ${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 48) return ` · ${hours}h ${mins % 60}m`
  return ` · ${Math.round(hours / 24)}d`
}

const toLimits = (raw: readonly Limit[]): Limit[] =>
  raw.map(r => ({ kind: r.kind, percentUsed: r.percentUsed, resetsAt: r.resetsAt }))

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    try {
      const usage = await $.session.usage()
      if (usage.rateLimits.length > 0) await update($, limits, () => toLimits(usage.rateLimits))
    } catch {
      // no reading yet; session.measure fills it in after the first response
    }
    return result
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits')) {
      await update($, limits, () => toLimits(e.rateLimits))
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const rows = await read($, limits)
    if (e.props.hasSurvey || !Array.isArray(rows) || rows.length === 0) return next(e)

    const ui = $.ui.resolve(e)
    const { Box, Text } = ui
    const Svg = 'Svg' in ui ? ui.Svg : undefined
    const now = await $.clock.now()

    return (
      <Box flexDirection="row" flexWrap="wrap" alignItems="center" columnGap="lg" rowGap="xs">
        {rows.map(r => {
          const pct = Math.max(0, Math.min(100, r.percentUsed))
          const isHigh = r.percentUsed > 75
          const bar = !Svg ? (
            <Box width={BAR_COLS} height={1} backgroundColor="userMessageBackground">
              {pct > 0 ? (
                <Box width={Math.max(1, Math.round((pct / 100) * BAR_COLS))} height={1} backgroundColor={isHigh ? 'error' : 'suggestion'} />
              ) : null}
            </Box>
          ) : (
            <Svg source={pill(pct, isHigh)} alt={`${Math.round(pct)}% used`} width={BAR_W} height={BAR_H} />
          )
          return (
            <Box key={r.kind} flexDirection="row" alignItems="center" gap="xs">
              <Text dimColor>{label(r.kind)}</Text>
              {bar}
              <Text dimColor>
                {r.percentUsed}%{resetText(r.resetsAt, now)}
              </Text>
            </Box>
          )
        })}
      </Box>
    )
  })
}
