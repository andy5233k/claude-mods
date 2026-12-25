import { atom, read, update } from 'claude-code'
import type { Register, EngineInterface } from 'claude-code'

import type { Activity, TodoItem } from '../types'

const PANE = 'chat-inspector'
const TITLE = 'In this chat'

const EMPTY: Activity = {
  todos: [],
  connectors: {},
  tools: {},
  skills: [],
  filesRead: [],
  filesWritten: [],
  running: {},
  total: 0,
  names: {},
}

// Bump the shape tag whenever Activity's fields change.
const activity = atom({ plugin: 'chat-inspector', key: 'activity' } as const, EMPTY, {
  shape: 'activity-2',
})
const collapsed = atom({ plugin: 'chat-inspector', key: 'collapsed' } as const, [] as string[])

type Args = Record<string, unknown>

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

const addUnique = (list: string[], item: string | undefined, max = 60) =>
  !item || list.includes(item) ? list : [...list, item].slice(-max)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The desktop app's own plumbing (plan list, panes, sessions): not connectors. */
const isAppServer = (server: string) => server.startsWith('ccd_') || server === 'Claude_Browser'

function splitMcp(tool: string): { server: string; name: string } {
  const rest = tool.slice('mcp__'.length)
  const cut = rest.lastIndexOf('__')
  if (cut < 0) return { server: rest, name: rest }
  return { server: rest.slice(0, cut), name: rest.slice(cut + 2) }
}

// ---------- connector names & colors ----------

const BRANDS: { name: string; color: string; words: string[] }[] = [
  { name: 'Gmail', color: '#EA4335', words: ['gmail', 'email', 'inbox', 'draft', 'thread'] },
  { name: 'Google Calendar', color: '#4285F4', words: ['calendar', 'event', 'attendee'] },
  { name: 'Google Drive', color: '#0F9D58', words: ['google drive', 'drive', 'shared drive'] },
  { name: 'Google Sheets', color: '#188038', words: ['spreadsheet', 'sheet'] },
  { name: 'Google Slides', color: '#F4B400', words: ['presentation', 'slide'] },
  { name: 'Google Docs', color: '#4285F4', words: ['google doc'] },
  { name: 'Claude Docs', color: '#D97757', words: ['living doc', 'doc'] },
  { name: 'Figma', color: '#A259FF', words: ['figma', 'figjam'] },
  { name: 'Supabase', color: '#3ECF8E', words: ['supabase', 'postgres', 'migration'] },
  { name: 'GitHub', color: '#24292F', words: ['github', 'pull request', 'repository'] },
  { name: 'n8n', color: '#EA4B71', words: ['n8n', 'workflow'] },
  { name: 'Apollo', color: '#5B4DFF', words: ['apollo', 'prospect'] },
  { name: 'Razorpay', color: '#0C2651', words: ['razorpay', 'payment', 'refund'] },
  { name: 'Cloudflare', color: '#F38020', words: ['cloudflare', 'worker', 'r2 bucket'] },
  { name: 'ElevenLabs', color: '#111111', words: ['elevenlabs', 'voice', 'speech'] },
  { name: 'Firecrawl', color: '#FF6B00', words: ['firecrawl', 'scrape', 'alexandria'] },
  { name: 'CodeRabbit', color: '#FF570A', words: ['coderabbit'] },
]
const PALETTE = ['#D97757', '#4285F4', '#0F9D58', '#A259FF', '#F4B400', '#EA4335', '#14B8A6']

function guessName(text: string): string | undefined {
  const t = text.toLowerCase()
  let best: { name: string; score: number } | undefined
  for (const b of BRANDS) {
    const score = b.words.reduce((s, w) => s + (t.split(w).length - 1) * (w.length > 6 ? 3 : 1), 0)
    if (score > 0 && (!best || score > best.score)) best = { name: b.name, score }
  }
  return best?.name
}

function serverLabel(server: string, names: Record<string, string>): string {
  if (names[server]) return names[server]
  if (UUID.test(server)) return 'Connector'
  const plain = server.replace(/^plugin_[^_]+_/, '').replace(/^claude_ai_/, '').replace(/[_-]+/g, ' ')
  const brand = BRANDS.find(b => b.name.toLowerCase() === plain.toLowerCase())
  return brand?.name ?? plain.replace(/\b\w/g, c => c.toUpperCase())
}

function colorFor(label: string): string {
  const brand = BRANDS.find(b => b.name === label)
  if (brand) return brand.color
  let h = 0
  for (const c of label) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return PALETTE[h % PALETTE.length] ?? "#D97757"
}

async function nameServer($: EngineInterface, server: string) {
  const a = await read($, activity)
  if (a.names[server] || !UUID.test(server)) return
  try {
    const tools = await $.tool.list()
    const prefix = `mcp__${server}__`
    const text = tools
      .filter(t => t.name.startsWith(prefix))
      .map(t => `${t.name.slice(prefix.length).replace(/_/g, ' ')} ${t.description}`)
      .join(' ')
    const name = guessName(text)
    if (name) await update($, activity, x => ({ ...x, names: { ...x.names, [server]: name } }))
  } catch {
    // leave it as "Connector"
  }
}

// ---------- recording ----------

function baseName(path: string): { name: string; dir: string } {
  const norm = path.replace(/\\/g, '/')
  const i = norm.lastIndexOf('/')
  if (i < 0) return { name: norm, dir: '' }
  const parts = norm.slice(0, i).split('/')
  const dir = parts.slice(-2).join('/')
  return { name: norm.slice(i + 1), dir: dir.length > 28 ? (parts[parts.length - 1] ?? "") : dir }
}

const asStatus = (v: unknown): TodoItem['status'] =>
  v === 'completed' || v === 'in_progress' ? v : 'pending'

function applyTodos(a: Activity, tool: string, args: Args): Activity {
  if (tool === 'TodoWrite' && Array.isArray(args.todos)) {
    const todos = (args.todos as Args[]).map(t => ({
      content: str(t.content) ?? str(t.activeForm) ?? '…',
      status: asStatus(t.status),
    }))
    return { ...a, todos }
  }
  if (tool.endsWith('update_plan')) {
    let todos = a.todos
    let todoTitle = a.todoTitle
    if (Array.isArray(args.items)) {
      todos = (args.items as Args[]).map(t => ({ content: str(t.content) ?? '…', status: asStatus(t.status) }))
      todoTitle = str(args.intro) ?? todoTitle
    }
    if (args.advance === true) {
      const cur = todos.findIndex(t => t.status === 'in_progress')
      todos = todos.map((t, i) => (i === cur ? { ...t, status: 'completed' as const } : t))
      const nxt = todos.findIndex(t => t.status === 'pending')
      if (nxt >= 0) todos = todos.map((t, i) => (i === nxt ? { ...t, status: 'in_progress' as const } : t))
    }
    if (Array.isArray(args.done)) {
      const done = new Set((args.done as number[]).map(n => n - 1))
      todos = todos.map((t, i) => (done.has(i) ? { ...t, status: 'completed' as const } : t))
    }
    if (typeof args.start === 'number') {
      const s = args.start - 1
      todos = todos.map((t, i) =>
        i === s
          ? { ...t, status: 'in_progress' as const }
          : t.status === 'in_progress'
            ? { ...t, status: 'pending' as const }
            : t,
      )
    }
    return { ...a, todos, todoTitle }
  }
  return a
}

function record(a: Activity, tool: string, args: Args): Activity {
  let next: Activity = { ...a, total: a.total + 1 }
  if (tool.startsWith('mcp__')) {
    const { server, name } = splitMcp(tool)
    if (!isAppServer(server)) {
      const tools = { ...(next.connectors[server] ?? {}) }
      tools[name] = (tools[name] ?? 0) + 1
      next = { ...next, connectors: { ...next.connectors, [server]: tools } }
    }
  } else if (tool !== 'TodoWrite') {
    next = { ...next, tools: { ...next.tools, [tool]: (next.tools[tool] ?? 0) + 1 } }
  }
  if (tool === 'TodoWrite' || tool.endsWith('update_plan')) next = applyTodos(next, tool, args)

  const path = str(args.file_path) ?? str(args.notebook_path)
  if (tool === 'Read') next = { ...next, filesRead: addUnique(next.filesRead, path) }
  if (tool === 'Write' || tool === 'Edit' || tool === 'MultiEdit' || tool === 'NotebookEdit')
    next = { ...next, filesWritten: addUnique(next.filesWritten, path) }
  if (tool === 'Skill') next = { ...next, skills: addUnique(next.skills, str(args.skill)) }
  return next
}

function runningLabel(tool: string, args: Args, names: Record<string, string>): string {
  if (tool.startsWith('mcp__')) {
    const { server, name } = splitMcp(tool)
    return isAppServer(server) ? name.replace(/_/g, ' ') : `${serverLabel(server, names)} · ${name}`
  }
  const path = str(args.file_path)
  return path ? `${tool} ${baseName(path).name}` : (str(args.description) ?? tool)
}

async function memoryFiles($: EngineInterface) {
  try {
    const u = await $.session.usage({ breakdown: 'summary' })
    return (u.context?.breakdown?.memoryFiles ?? []).map(f => ({ path: f.path, type: f.type }))
  } catch {
    return [] as { path: string; type: string }[]
  }
}

// ---------- icons (desktop draws SVG; the terminal gets a glyph) ----------

const svg = (body: string, size = 16) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="#6b6b6b" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`

const ICONS = {
  todo: { svg: svg('<path d="M2 4l1.2 1.2L5.5 3"/><path d="M8 4h6"/><path d="M2 10l1.2 1.2L5.5 9"/><path d="M8 10h6"/>'), glyph: '☰' },
  plug: { svg: svg('<path d="M6 2v3M10 2v3"/><path d="M4 5h8v3a4 4 0 0 1-8 0z"/><path d="M8 12v2"/>'), glyph: '⚇' },
  file: { svg: svg('<path d="M4 1.5h5l3 3v10H4z"/><path d="M9 1.5v3h3"/><path d="M6 8h4M6 11h4"/>'), glyph: '▤' },
  bolt: { svg: svg('<path d="M9 1.5L3.5 9H8l-1 5.5L12.5 7H8z"/>'), glyph: 'ϟ' },
  tool: { svg: svg('<path d="M10.5 2a3 3 0 0 0-2.8 4L2.5 11.2a1.4 1.4 0 0 0 2 2L9.7 8a3 3 0 0 0 4-2.8l-1.8 1.3-1.6-.4-.4-1.6z"/>'), glyph: '⚒' },
  pencil: { svg: svg('<path d="M11 2.5l2.5 2.5L6 12.5 3 13l.5-3z"/>'), glyph: '✎' },
} satisfies Record<string, { svg: string; glyph: string }>

const check = (state: TodoItem['status']) =>
  state === 'completed'
    ? `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18"><circle cx="9" cy="9" r="8" fill="#22a55b"/><path d="M5.3 9.2l2.4 2.3 4.8-4.9" stroke="#fff" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`
    : state === 'in_progress'
      ? `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18"><circle cx="9" cy="9" r="7.2" fill="none" stroke="#d97757" stroke-width="1.6"/><circle cx="9" cy="9" r="3.6" fill="#d97757"/></svg>`
      : `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18"><circle cx="9" cy="9" r="7.2" fill="none" stroke="#b5b5b5" stroke-width="1.4"/></svg>`

const tile = (label: string) => {
  const color = colorFor(label)
  const letter = (label.replace(/^Google /, '')[0] ?? '?').toUpperCase()
  return `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 30 30"><rect x="0.5" y="0.5" width="29" height="29" rx="7" fill="#fff" stroke="#e3e3e3"/><rect x="7" y="7" width="16" height="16" rx="4" fill="${color}"/><text x="15" y="19.2" text-anchor="middle" font-family="-apple-system,Segoe UI,sans-serif" font-size="11" font-weight="700" fill="#fff">${letter}</text></svg>`
}

// ---------- the module ----------

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'in-this-chat',
      description: 'Open the "In this chat" pane: tools, connectors, files and skills Claude is using',
    })
    // Switchboard shows this view in its own panel (an In this chat tab), so
    // open a separate one only when Switchboard is not loaded.
    const { value: plugins } = await $.state.get({ plugin: 'engine', key: 'plugins' })
    const hasBoard = (plugins ?? []).some(p => p.name === 'switchboard' && p.state === 'enabled')
    if (!hasBoard) void $.ui.open({ id: PANE, title: TITLE })
    return next(e)
  })

  on('command.run', { command: 'in-this-chat' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: '"In this chat" pane opened.' }
  })

  on('skill.prompt', async ($, e, next) => {
    await update($, activity, a => ({ ...a, skills: addUnique(a.skills, e.skill) }))
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const args = e as unknown as Args
    const id = e.tool_use_id
    const names = (await read($, activity)).names
    const label = runningLabel(e.tool, args, names)
    await update($, activity, a => ({ ...record(a, e.tool, args), running: { ...a.running, [id]: label } }))
    if (e.tool.startsWith('mcp__')) void nameServer($, splitMcp(e.tool).server)
    try {
      return await next(e)
    } finally {
      await update($, activity, a => {
        const running = { ...a.running }
        delete running[id]
        return { ...a, running }
      })
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e) => drawPanel($, e))

  // The same view as a component, so Switchboard can show it in its own panel.
  on('ui.render', { plugin: 'chat-inspector', component: 'panel' }, ($, e) => drawPanel($, e))
}

async function drawPanel($: EngineInterface, e: any) {
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    const Svg = 'Svg' in ui ? ui.Svg : undefined
    const a = await read($, activity)
    const shut = await read($, collapsed)
    const mem = await memoryFiles($)
    const glance = e.props.placement === 'widget'
    const allHidden = shut.includes('*')

    const icon = (source: string, glyph: string, alt: string, size = 16) =>
      Svg ? <Svg source={source} alt={alt} width={size} height={size} /> : <Text dimColor>{glyph}</Text>

    const toggle = (name: string) => () =>
      update($, collapsed, list => (list.includes(name) ? list.filter(n => n !== name) : [...list, name]))

    const Divider = () => <Box height={0.06} backgroundColor="promptBorder" marginY={0.3} />

    const Card = (key: string, iconKey: keyof typeof ICONS, title: string, count: string | number, body: JSX.Element) => {
      const isShut = shut.includes(key)
      return (
        <Box key={key} flexDirection="column" gap={0.6} borderStyle="round" borderColor="promptBorder" paddingX={1.2} paddingY={0.9}>
          <Box flexDirection="row" justifyContent="space-between" alignItems="center">
            <Box flexDirection="row" gap={0.8} alignItems="center">
              {icon(ICONS[iconKey].svg, ICONS[iconKey].glyph, title)}
              <Text weight="semibold">{title}</Text>
            </Box>
            <Button plain dimColor label={String(count)} hover={{ underline: true }} onPress={toggle(key)} />
          </Box>
          {!isShut && body}
        </Box>
      )
    }

    const done = a.todos.filter(t => t.status === 'completed').length
    const runningNow = Object.values(a.running)
    const servers = Object.entries(a.connectors)
    const builtins = Object.entries(a.tools).sort((x, y) => y[1] - x[1])

    if (glance) {
      return (
        <Box flexDirection="column" gap={0.3}>
          <Text weight="semibold">{runningNow[0] ?? 'Idle'}</Text>
          {a.todos.length > 0 && <Text dimColor>To-do {done} of {a.todos.length}</Text>}
        </Box>
      )
    }

    // To-do
    const todoBody = (
      <Box flexDirection="column" gap={0.5}>
        {a.todoTitle && <Text weight="semibold" size="body">{a.todoTitle}</Text>}
        {a.todoTitle && <Divider />}
        {a.todos.map(t => (
          <Box flexDirection="row" gap={0.8} alignItems="center">
            {Svg ? (
              <Svg source={check(t.status)} alt={t.status} width={18} height={18} />
            ) : (
              <Text color={t.status === 'completed' ? 'success' : t.status === 'in_progress' ? 'claude' : 'inactive'}>
                {t.status === 'completed' ? '✔' : t.status === 'in_progress' ? '◉' : '○'}
              </Text>
            )}
            <Text
              dimColor={t.status === 'completed'}
              strikethrough={t.status === 'completed'}
              weight={t.status === 'in_progress' ? 'semibold' : 'regular'}
            >
              {t.content}
            </Text>
          </Box>
        ))}
      </Box>
    )

    // Connectors
    const connectorBody = (
      <Box flexDirection="column" gap={0.8}>
        {servers.map(([server, tools], i) => {
          const label = serverLabel(server, a.names)
          const calls = Object.values(tools).reduce((s, n) => s + n, 0)
          return (
            <Box flexDirection="column" gap={0.8}>
              {i > 0 && <Divider />}
              <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
                <Box flexDirection="row" gap={1} alignItems="center" flexShrink={1}>
                  {Svg ? <Svg source={tile(label)} alt={label} width={30} height={30} /> : <Text color={colorFor(label)}>■</Text>}
                  <Box flexDirection="column" flexShrink={1}>
                    <Text weight="medium">{label}</Text>
                    <Text mono dimColor size="footnote" wrap="truncate-end">
                      {Object.keys(tools).join(', ')}
                    </Text>
                  </Box>
                </Box>
                <Box flexDirection="row" gap={0.4} alignItems="center">
                  <Text weight="semibold" color="claude" tabular>{calls}</Text>
                  <Text dimColor>{calls === 1 ? 'call' : 'calls'}</Text>
                </Box>
              </Box>
            </Box>
          )
        })}
      </Box>
    )

    // Context files
    const fileRow = (path: string, tag?: string) => {
      const { name, dir } = baseName(path)
      return (
        <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
          <Box flexDirection="row" gap={1} flexShrink={1} alignItems="center">
            <Text weight="medium">{name}</Text>
            <Text dimColor size="footnote" wrap="truncate-start">{dir}</Text>
          </Box>
          {tag && (
            <Box backgroundColor="promptBorder" paddingX={0.6} paddingY={0.1}>
              <Text size="caption" dimColor>{tag}</Text>
            </Box>
          )}
        </Box>
      )
    }

    const contextCount = mem.length + a.filesRead.length
    const contextBody = (
      <Box flexDirection="column" gap={0.6}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text dimColor size="footnote">Files read</Text>
          <Text dimColor size="footnote" tabular>{a.filesRead.length}</Text>
        </Box>
        {mem.map(f => fileRow(f.path, 'auto'))}
        {a.filesRead.slice(-15).map(p => fileRow(p))}
      </Box>
    )

    const writtenBody = <Box flexDirection="column" gap={0.6}>{a.filesWritten.map(p => fileRow(p, 'edited'))}</Box>

    const skillsBody = (
      <Box flexDirection="column" gap={0.4}>
        {a.skills.map(s => (
          <Text mono>/{s}</Text>
        ))}
      </Box>
    )

    const toolsBody = (
      <Box flexDirection="row" flexWrap="wrap" gap={0.6}>
        {builtins.map(([tool, n]) => (
          <Box flexDirection="row" gap={0.5} borderStyle="round" borderColor="promptBorder" paddingX={0.7} paddingY={0.15}>
            <Text mono size="footnote">{tool}</Text>
            <Text dimColor size="footnote" tabular>{n}</Text>
          </Box>
        ))}
      </Box>
    )

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="row" justifyContent="space-between" alignItems="center">
          <Text size="heading" weight="semibold">{TITLE}</Text>
          <Box backgroundColor="promptBorder" paddingX={0.8} paddingY={0.15}>
            <Button plain label={allHidden ? 'Show' : 'Hide'} onPress={toggle('*')} />
          </Box>
        </Box>

        {runningNow.length > 0 && (
          <Box flexDirection="column" gap={0.2}>
            {runningNow.map(l => (
              <Text color="claude" size="footnote" wrap="truncate-end">✻ {l}</Text>
            ))}
          </Box>
        )}

        {!allHidden && (
          <Box flexDirection="column" gap={1}>
            {a.todos.length > 0 && Card('todo', 'todo', 'To-do', `${done} of ${a.todos.length}`, todoBody)}
            {servers.length > 0 && Card('conn', 'plug', 'Connectors', servers.length, connectorBody)}
            {contextCount > 0 && Card('ctx', 'file', 'Context files', contextCount, contextBody)}
            {a.skills.length > 0 && Card('skills', 'bolt', 'Skills', a.skills.length, skillsBody)}
            {a.filesWritten.length > 0 && Card('made', 'pencil', 'Made in this chat', a.filesWritten.length, writtenBody)}
            {builtins.length > 0 && Card('tools', 'tool', 'Tools', builtins.length, toolsBody)}
            {a.total === 0 && mem.length === 0 && (
              <Text dimColor>Nothing used yet. To-dos, connectors, files and skills show up here as Claude works.</Text>
            )}
          </Box>
        )}
      </Box>
    )
}
