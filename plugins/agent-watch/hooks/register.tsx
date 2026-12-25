import { atom, read, update } from 'claude-code'
import type { AgentInfo, EngineInterface, Register } from 'claude-code'

import type { Activity, Outcome, Task } from '../types'

const PANE = 'agent-watch'
const TITLE = 'Subagents'

const tasks = atom({ plugin: 'agent-watch', key: 'tasks' } as const, {}, { shape: 'tasks-1' })
const activity = atom({ plugin: 'agent-watch', key: 'activity' } as const, {}, { shape: 'activity-1' })
const outcomes = atom({ plugin: 'agent-watch', key: 'outcomes' } as const, {}, { shape: 'outcomes-1' })
const expanded = atom({ plugin: 'agent-watch', key: 'expanded' } as const, {}, { shape: 'expanded-1' })
const showFinished = atom({ plugin: 'agent-watch', key: 'showFinished' } as const, true)

const COLORS = ['#E8650A', '#D63B2F', '#1F8A4C', '#2457C5', '#D9467E', '#7B4FD0', '#C08A00', '#138A8A']

// A little pixel creature, drawn in the agent's colour.
const SPRITE = [' ▄█████▄ ', '██▀███▀██', ' ▀█▀█▀█▀ ']

const base = (p: string) => p.split(/[\\/]/).pop() || p
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()

function describeCall(tool: string, input: Record<string, unknown>): string {
  const str = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : undefined)
  const file = str('file_path') ?? str('notebook_path') ?? str('path')
  switch (tool) {
    case 'Read':
      return `Reading ${base(file ?? '')}`
    case 'Write':
      return `Writing ${base(file ?? '')}`
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return `Editing ${base(file ?? '')}`
    case 'Bash':
    case 'PowerShell':
      return `Running ${clip(oneLine(str('command') ?? ''), 60)}`
    case 'Grep':
      return `Searching for "${clip(str('pattern') ?? '', 40)}"`
    case 'Glob':
      return `Finding ${clip(str('pattern') ?? '', 40)}`
    case 'WebFetch':
      return `Fetching ${clip(str('url') ?? '', 50)}`
    case 'WebSearch':
      return `Searching the web: ${clip(str('query') ?? '', 40)}`
    default: {
      const target = file ? ` ${base(file)}` : ''
      return `${tool.replace(/^mcp__[^_]+__/, '')}${target}`
    }
  }
}

function pastTense(line: string): string {
  return line
    .replace(/^Reading /, 'Read ')
    .replace(/^Writing /, 'Wrote ')
    .replace(/^Editing /, 'Edited ')
    .replace(/^Running /, 'Ran ')
    .replace(/^Searching for /, 'Searched for ')
    .replace(/^Finding /, 'Found ')
    .replace(/^Fetching /, 'Fetched ')
}

function friendlyModel(id?: string): string {
  if (!id) return ''
  const m = id.match(/(opus|sonnet|haiku|fable)-(\d+)-(\d+)/i)
  const [, name = '', major = '', minor = ''] = m ?? []
  if (!m) return id
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} ${major}.${minor}`
}

function tokens(a: AgentInfo): number {
  // Same figure Claude Code reports for a subagent: latest input plus all output.
  return a.tokenCount
}

const fmtTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k tokens` : `${n} tokens`)
function fmtTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

type Kind = 'running' | 'done' | 'failed'
function kindOf(a: AgentInfo, out?: Outcome): Kind {
  if (out) return out.status === 'completed' ? 'done' : 'failed'
  if (a.status === 'failed' || a.status === 'killed') return 'failed'
  if (a.status === 'completed' || a.taskStatus === 'completed') return 'done'
  return 'running'
}

let ticker: { cancel: () => void } | undefined

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'agent-panel',
      description: 'Show or hide the live subagents panel',
    })
    // Switchboard shows this view in its own panel (a Subagents tab), so open
    // a separate one only when Switchboard is not loaded.
    const { value: plugins } = await $.state.get({ plugin: 'engine', key: 'plugins' })
    const hasBoard = (plugins ?? []).some(p => p.name === 'switchboard' && p.state === 'enabled')
    if (!hasBoard) void $.ui.open({ id: PANE, title: TITLE })
    // Redraw once a second so elapsed times tick while agents run.
    ticker?.cancel()
    ticker = $.clock.every(1000, () => $.ui.invalidate('ui.render'))
    return next(e)
  })

  on('command.run', { command: 'agent-panel' }, async $ => {
    const isUp = (await $.ui.panes()).some(p => p.id === PANE)
    if (isUp) {
      await $.ui.close({ id: PANE })
      return { text: 'Subagents panel hidden.' }
    }
    const opened = await $.ui.open({ id: PANE, title: TITLE })
    return { text: opened.isPlaced ? 'Subagents panel shown.' : 'Subagents panel opened (this surface does not draw panes here).' }
  })

  // Remember what each subagent was asked to do.
  on('agent.spawn', async ($, e, next) => {
    const r = await next(e)
    const id = (r as { agentId?: string }).agentId
    if (id) {
      await update($, tasks, all => ({
        ...all,
        [id]: {
          prompt: e.prompt,
          description: e.description,
          type: e.subagentType,
          color: Object.keys(all).length % COLORS.length,
        } satisfies Task,
      }))
    }
    return r
  }).catch(($, e, next) => next(e))

  // Track the tool each subagent is using right now.
  on('tool.call', async ($, e, next) => {
    const id = e.agentId
    if (!id) return next(e)
    const line = describeCall(e.tool, e as unknown as Record<string, unknown>)
    await update($, activity, all => {
      const was: Activity = all[id] ?? { lines: [], steps: 0 }
      return { ...all, [id]: { ...was, current: line } }
    })
    const ran = await next(e)
    await update($, activity, all => {
      const was: Activity = all[id] ?? { lines: [], steps: 0 }
      return {
        ...all,
        [id]: { current: undefined, steps: was.steps + 1, lines: [...was.lines, pastTense(line)].slice(-2) },
      }
    })
    return ran
  }).catch(($, e, next) => next(e))

  // Keep each subagent's final result.
  on('agent.report', async ($, e, next) => {
    const endedAt = await $.clock.now()
    await update($, outcomes, all => ({
      ...all,
      [e.agentId]: { status: e.status, text: e.text, endedAt } satisfies Outcome,
    }))
    return next(e)
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e) => drawPanel($, e))

  // The same view as a component, so Switchboard can show it in its own panel.
  on('ui.render', { plugin: 'agent-watch', component: 'panel' }, ($, e) => drawPanel($, e))
}

async function drawPanel($: EngineInterface, e: any) {
    const { Box, Text, Button } = $.ui.resolve(e)
    const now = await $.clock.now()
    const agents = (await $.agent.list()).filter(a => a.kind === 'local_agent')
    const allTasks = await read($, tasks)
    const allActivity = await read($, activity)
    const allOutcomes = await read($, outcomes)
    const open = await read($, expanded)
    const finishedOpen = await read($, showFinished)

    const rows = agents.map(a => {
      const out = allOutcomes[a.id]
      const kind = kindOf(a, out)
      const task = allTasks[a.id]
      const act = allActivity[a.id] ?? { lines: [], steps: 0 }
      const end = kind === 'running' ? now : (out?.endedAt ?? now)
      return {
        a,
        kind,
        out,
        act,
        title: task?.description || a.description || a.name || a.type,
        prompt: task?.prompt ?? a.label,
        type: task?.type ?? a.type,
        color: COLORS[(task?.color ?? 0) % COLORS.length] ?? '#888888',
        elapsed: fmtTime(end - a.startTime),
      }
    })
    const running = rows.filter(r => r.kind === 'running').sort((x, y) => x.a.startTime - y.a.startTime)
    const finished = rows.filter(r => r.kind !== 'running').sort((x, y) => y.a.startTime - x.a.startTime)

    const plural = (n: number) => `${n} step${n === 1 ? '' : 's'}`
    const word = { running: 'Running', done: 'Done', failed: 'Failed' } as const
    const tone = { running: 'suggestion', done: 'success', failed: 'error' } as const
    const mark = { running: '●', done: '✓', failed: '✕' } as const

    const Sprite = (color: string) => (
      <Box mono flexDirection="column" flexShrink={0}>
        {SPRITE.map(l => (
          <Text color={color}>{l}</Text>
        ))}
      </Box>
    )

    // Full card, as in the sample: creature on the left, details on the right.
    const Card = (r: (typeof rows)[number]) => {
      const lines = r.kind === 'running' && r.act.current ? [...r.act.lines.slice(-1), r.act.current] : r.act.lines
      const result = r.kind !== 'running' && r.out?.text ? oneLine(r.out.text) : undefined
      return (
        <Box
          key={r.a.id}
          flexDirection="row"
          alignItems="center"
          gap={2}
          borderStyle="round"
          borderColor="promptBorder"
          paddingX={2}
          paddingY={1}
        >
          {Sprite(r.color)}
          <Box flexDirection="column" flexGrow={1} flexShrink={1}>
            <Box flexDirection="row" justifyContent="space-between" gap={1}>
              <Text weight="semibold" wrap="truncate-end">
                {r.title}
              </Text>
              <Text color={tone[r.kind]}>{mark[r.kind]}</Text>
            </Box>
            <Box flexDirection="row" justifyContent="space-between" gap={1}>
              <Text dimColor wrap="truncate-end">
                {r.type}
                {r.a.model ? ` · ${friendlyModel(r.a.model)}` : ''}
              </Text>
              <Text dimColor tabular>
                {fmtTokens(tokens(r.a))} · {r.elapsed}
              </Text>
            </Box>
            <Text dimColor size="footnote" wrap="truncate-end">
              {oneLine(r.prompt)}
            </Text>
            <Box marginTop={1}>
              <Text color={tone[r.kind]} weight="medium">
                {word[r.kind]} · {plural(r.act.steps)}
              </Text>
            </Box>
            {lines.length === 0 && r.kind === 'running' && <Text dimColor>{'  '}Thinking…</Text>}
            {lines.map(l => (
              <Text wrap="truncate-end">
                {'  '}
                {l}
              </Text>
            ))}
            {result && (
              <Text dimColor maxLines={2}>
                {'  → '}
                {result}
              </Text>
            )}
            <Box marginTop={1} width="100%" height={0.3} backgroundColor={r.color} />
          </Box>
        </Box>
      )
    }

    // Finished agent folded to one line: colour, mark, title, result, time.
    const Collapsed = (r: (typeof rows)[number]) => {
      const summary = r.out?.text ? oneLine(r.out.text) : word[r.kind]
      return (
        <Box
          key={r.a.id}
          flexDirection="row"
          alignItems="center"
          gap={1}
          borderStyle="round"
          borderColor="promptBorder"
          paddingX={2}
        >
          <Text color={r.color}>■</Text>
          <Text color={tone[r.kind]}>{mark[r.kind]}</Text>
          <Text weight="semibold">
            {r.title}
          </Text>
          <Box flexGrow={1} flexShrink={1}>
            <Text dimColor wrap="truncate-end">
              {summary}
            </Text>
          </Box>
          <Text dimColor tabular>
            {r.elapsed}
          </Text>
          <Button
            key={`x-${r.a.id}`}
            plain
            label="Details"
            onPress={() => update($, expanded, all => ({ ...all, [r.a.id]: true }))}
          />
        </Box>
      )
    }

    const Header = (label: string, color: 'suggestion' | 'warning') => (
      <Text weight="semibold" color={color}>
        {label}
      </Text>
    )

    return (
      <Box flexDirection="column" gap={1}>
        {Header(`Running · ${running.length}`, 'suggestion')}
        {running.length === 0 && <Text dimColor>No subagents running.</Text>}
        {running.map(r => Card(r))}
        {finished.length > 0 && (
          <Box marginTop={1}>
            <Button
              key="finished-toggle"
              plain
              label={`${finishedOpen ? '▾' : '▸'} Finished · ${finished.length}`}
              onPress={() => update($, showFinished, v => !v)}
            />
          </Box>
        )}
        {finishedOpen &&
          finished.map(r =>
            open[r.a.id] ? (
              <Box key={`o-${r.a.id}`} flexDirection="column">
                {Card(r)}
                <Box flexDirection="row" justifyContent="flex-end">
                  <Button
                    key={`c-${r.a.id}`}
                    plain
                    label="Collapse"
                    onPress={() => update($, expanded, all => ({ ...all, [r.a.id]: false }))}
                  />
                </Box>
              </Box>
            ) : (
              Collapsed(r)
            ),
          )}
      </Box>
    )
}
