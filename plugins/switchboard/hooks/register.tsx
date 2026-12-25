import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { SwitchboardMod } from '../types'

// Switchboard: one box that lists every mod this machine has ever loaded.
//
// Nothing is lost: each mod is written to $.store (kept across chats) the
// first time it is seen, by any of three roads:
//   1. plugin.register   - the engine announces every plugin as it loads
//   2. engine 'plugins'  - the session's plugin list, read at start and on change
//   3. Rescan / /switchboard - the same read, on demand
// A mod that later goes missing stays listed, marked "not loaded", never dropped.

type $ = EngineInterface
type Registry = Record<string, SwitchboardMod>

const SELF = 'switchboard'
const PANE = 'switchboard'

const mods = atom({ plugin: 'switchboard', key: 'mods' } as const, [], { shape: 'mods-1' })
const off = atom({ plugin: 'switchboard', key: 'off' } as const, [], { shape: 'off-1' })
const hidden = atom({ plugin: 'switchboard', key: 'hidden' } as const, [], { shape: 'hidden-1' })
// Which tab the panel shows: the Subagents view (drawn by agent-watch) or the mods list.
const view = atom({ plugin: 'switchboard', key: 'view' } as const, 'agents' as 'agents' | 'chat' | 'browser' | 'mods')

// Session-local copies of the flags, read by gating hooks without awaiting.
let offSet = new Set<string>()
let hiddenSet = new Set<string>()
let currentView: 'agents' | 'chat' | 'browser' | 'mods' = 'agents'
let ticker: { cancel: () => void } | undefined

// A mod is a plugin with a hooks module. plugin.register says so exactly; an
// entry only the engine's list has named is judged by what it adds: skill packs
// add `pack:skill` commands, and the engine's own built-ins are never shown.
function isModEntry(m: SwitchboardMod): boolean {
  if (m.source === 'builtin' || m.source.endsWith('@builtin')) return false
  if (m.isMod !== undefined) return m.isMod
  // Saved before the box recorded isMod: a description means plugin.register
  // read its manifest then; the next chat's load settles it exactly.
  return !m.description && !(m.command ?? '').includes(':')
}

async function loadRegistry($: $): Promise<Registry> {
  return ((await $.store.get('registry')) as Registry | undefined) ?? {}
}

async function publish($: $, reg: Registry) {
  await $.store.set('registry', reg)
  const list = Object.values(reg).sort((a, b) => a.firstSeen - b.firstSeen)
  await update($, mods, () => list)
}

async function loadFlags($: $) {
  offSet = new Set(((await $.store.get('off')) as string[] | undefined) ?? [])
  hiddenSet = new Set(((await $.store.get('hidden')) as string[] | undefined) ?? [])
  await update($, off, () => [...offSet].sort())
  await update($, hidden, () => [...hiddenSet].sort())
}

async function saveFlags($: $) {
  const o = [...offSet].sort()
  const h = [...hiddenSet].sort()
  await $.store.set('off', o)
  await $.store.set('hidden', h)
  await update($, off, () => o)
  await update($, hidden, () => h)
}

// Add or refresh one entry. Returns true when the mod is new to the box.
function remember(reg: Registry, name: string, patch: Partial<SwitchboardMod>): boolean {
  if (name === SELF) return false
  const now = Date.now()
  const had = reg[name]
  const kept = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined))
  reg[name] = {
    name,
    description: '',
    source: 'unknown',
    status: 'on',
    firstSeen: now,
    ...had,
    ...kept,
    lastSeen: now,
  } as SwitchboardMod
  return !had
}

async function describeMod($: $, root: string): Promise<string | undefined> {
  if (!root || root === 'builtin') return undefined
  try {
    const manifest = JSON.parse(String(await $.fs.read(`${root}/.claude-plugin/plugin.json`)))
    return typeof manifest.description === 'string' ? manifest.description : undefined
  } catch {
    return undefined
  }
}

async function commandsByPlugin($: $): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  try {
    for (const c of await $.command.list()) {
      if (c.plugin && !map.has(c.plugin)) map.set(c.plugin, c.name)
    }
  } catch {}
  return map
}

// Road 4: the mod folders on disk. A mod made in another chat sits in that
// chat's own folder and never loads here, so only the disk can tell of it.
async function scanDisk($: $, reg: Registry, fresh: string[]) {
  const root = $.plugin.root.replace(/\\/g, '/')
  const at = root.lastIndexOf('/.claude/')
  let claude = at >= 0 ? root.slice(0, at + '/.claude'.length) : ''
  // Installed from a folder outside .claude: look in the home folder's .claude instead.
  if (!claude) {
    const home = ((await $.env.get('USERPROFILE').catch(() => undefined)) || (await $.env.get('HOME').catch(() => undefined)) || '').trim()
    if (!home) return
    claude = `${home.replace(/\\/g, '/').replace(/\/+$/, '')}/.claude`
  }
  const folders: string[] = []
  const dirs = async (path: string) => {
    try {
      return (await $.fs.list(path)).filter(x => x.kind === 'dir').map(x => `${path}/${x.name}`)
    } catch {
      return []
    }
  }
  for (const chat of await dirs(`${claude}/dev-mods`)) folders.push(...(await dirs(chat)))
  folders.push(...(await dirs(`${claude}/mods`)))

  for (const dir of folders) {
    let manifest: { name?: unknown; description?: unknown }
    let hooks: { modules?: unknown }
    try {
      manifest = JSON.parse(String(await $.fs.read(`${dir}/.claude-plugin/plugin.json`)))
      hooks = JSON.parse(String(await $.fs.read(`${dir}/hooks/hooks.json`)))
    } catch {
      continue
    }
    const name = typeof manifest.name === 'string' ? manifest.name : undefined
    const modules = Array.isArray(hooks.modules) ? hooks.modules.map(String) : []
    if (!name || name === SELF || modules.length === 0) continue
    let drawsUi: boolean | undefined
    try {
      const code = await Promise.all(modules.map(m => $.fs.read(`${dir}/hooks/${m.replace(/^\.\//, '')}`)))
      drawsUi = code.some(text => /ui\.render|ui\.open/.test(String(text)))
    } catch {}
    const isNew = remember(reg, name, {
      isMod: true,
      folder: dir,
      drawsUi,
      description: typeof manifest.description === 'string' ? manifest.description : undefined,
    })
    if (isNew) fresh.push(name)
  }
}

// Reconcile the registry with what the engine says is loaded right now.
async function sync($: $, announce: boolean) {
  const reg = await loadRegistry($)
  const wasEmpty = Object.keys(reg).length === 0
  const { value: live } = await $.state.get({ plugin: 'engine', key: 'plugins' })
  const cmds = await commandsByPlugin($)
  const seen = new Set<string>()
  const fresh: string[] = []
  await scanDisk($, reg, fresh)

  for (const p of live ?? []) {
    seen.add(p.name)
    const status: SwitchboardMod['status'] = offSet.has(p.name)
      ? 'off'
      : p.state === 'enabled' ? 'on' : p.state === 'failed' ? 'failed' : 'off'
    if (remember(reg, p.name, { source: p.scope, status, command: cmds.get(p.name) })) {
      if (isModEntry(reg[p.name]!)) fresh.push(p.name)
    }
  }
  for (const m of Object.values(reg)) {
    if (!seen.has(m.name)) m.status = offSet.has(m.name) ? 'off' : 'missing'
  }
  await publish($, reg)
  if (announce && !wasEmpty && fresh.length) {
    $.ui.toast(`Switchboard found ${fresh.length === 1 ? 'a new mod' : `${fresh.length} new mods`}: ${fresh.join(', ')}`)
  }
}

async function setOff($: $, name: string, isOff: boolean) {
  isOff ? offSet.add(name) : offSet.delete(name)
  await saveFlags($)
  const reg = await loadRegistry($)
  if (reg[name]) reg[name].status = isOff ? 'off' : 'on'
  await publish($, reg)
  // Its panes and band row go out of sight now (the render hooks read `off`);
  // a reload then unloads it for real (plugin.register refuses it) or, when
  // switched back on, loads it again.
  try {
    await $.command.run({ command: 'reload-plugins' })
    $.ui.toast(isOff ? `${title(name)} is off.` : `${title(name)} is on.`)
  } catch {
    $.ui.toast(isOff
      ? `${title(name)} is out of sight now and fully off from the next load (/reload-plugins or a new chat).`
      : `${title(name)} comes back at the next load (/reload-plugins or a new chat).`)
  }
}

async function setHidden($: $, name: string, isHidden: boolean) {
  isHidden ? hiddenSet.add(name) : hiddenSet.delete(name)
  await saveFlags($)
}

async function setView($: $, next: 'agents' | 'chat' | 'browser' | 'mods') {
  currentView = next
  await $.store.set('view', next)
  await update($, view, () => next)
}

async function forget($: $, name: string) {
  const reg = await loadRegistry($)
  delete reg[name]
  offSet.delete(name)
  hiddenSet.delete(name)
  await saveFlags($)
  await publish($, reg)
}

// --- drawing helpers (pure: no $) -------------------------------------------

// Every drawing carries its own light and dark colours: on desktop an Svg reads
// the app's mode through prefers-color-scheme.
const STYLE = `<style>
.s{fill:none;stroke:#6f6f6f;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.f{fill:#6f6f6f}
.box{fill:#ffffff;stroke:#d9d9d9}
.on{fill:#2fb34a}
.off{fill:#cfcfcf}
.knob{fill:#ffffff}
@media (prefers-color-scheme: dark){
.s{stroke:#a3a3a3}
.f{fill:#a3a3a3}
.box{fill:#262626;stroke:#3d3d3d}
.on{fill:#30b14c}
.off{fill:#4a4a4a}
.knob{fill:#f5f5f5}
}
</style>`

function title(name: string): string {
  return name.split(/[-_ ]+/).filter(Boolean).map(w => w[0]!.toUpperCase() + w.slice(1)).join(' ')
}

const svg = (w: number, h: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${STYLE}${body}</svg>`

const stroke = `class="s"`

// One line icon per mod, picked from words in its name and description.
const ICONS: [RegExp, string][] = [
  [/inventory|inspect|in this chat|connector/, `<rect ${stroke} x="4" y="3" width="10" height="13" rx="1.5"/><path ${stroke} d="M7 2.5h4v2H7z"/>`],
  [/gauge|usage|context|meter|bar|token/, `<path ${stroke} d="M3 14V10M7 14V6M11 14V9M15 14V3"/>`],
  [/clock|cache|time|timer|cold/, `<circle ${stroke} cx="9" cy="9" r="7"/><path ${stroke} d="M9 5v4l2.5 2"/>`],
  [/handoff|refresh|move|fresh|transfer/, `<path ${stroke} d="M3 9h12M11 5l4 4-4 4"/>`],
  [/screen|share|privacy|private|hide|secret|guard/, `<path ${stroke} d="M9 2l6 2.5v4.5c0 3.5-2.6 6-6 7-3.4-1-6-3.5-6-7V4.5z"/>`],
  [/brain|dump|shape|prompt|write|brief|draft/, `<path ${stroke} d="M12.5 3.5l2 2L6 14H4v-2z"/>`],
  [/reflect|rule|learn|correct|memory|loop/, `<path ${stroke} d="M14 6a6 6 0 0 0-10.5 1M4 12a6 6 0 0 0 10.5-1"/><path ${stroke} d="M14 2.5V6h-3.5M4 15.5V12h3.5"/>`],
  [/tray|output|file|link|download/, `<path ${stroke} d="M2.5 10l2-6h9l2 6v4.5h-13zM2.5 10H6l1 2h4l1-2h3.5"/>`],
  [/helper|agent|subagent|desk|worker|progress/, `<path ${stroke} d="M5 3v12M13 3v12M9 3v12"/><path ${stroke} d="M3 6h4M7 11h4M11 8h4"/>`],
]
const PUZZLE = `<path ${stroke} d="M4 6h3a2 2 0 1 1 4 0h3v3a2 2 0 1 1 0 4v2H4v-3a2 2 0 1 0 0-4z"/>`

function iconFor(m: SwitchboardMod): string {
  const words = `${m.name} ${m.description}`.toLowerCase()
  const hit = ICONS.find(([re]) => re.test(words))
  return svg(18, 18, hit ? hit[1] : PUZZLE)
}

function eyeSvg(isHidden: boolean): string {
  const eye = `<path class="s" stroke-width="1.5" d="M7 15s3.2-4.6 7.5-4.6S22 15 22 15s-3.2 4.6-7.5 4.6S7 15 7 15z"/><circle class="f" cx="14.5" cy="15" r="2"/>`
  const slash = isHidden ? `<path class="s" d="M8.5 8.5l12 13"/>` : ''
  return svg(29, 30, `<rect class="box" x="0.75" y="0.75" width="27.5" height="28.5" rx="7" stroke-width="1.5"/>${eye}${slash}`)
}

function switchSvg(isOn: boolean): string {
  return svg(46, 28, `<rect class="${isOn ? 'on' : 'off'}" width="46" height="28" rx="14"/><circle class="knob" cx="${isOn ? 32 : 14}" cy="14" r="11"/>`)
}

export const register: Register = on => {
  // --- discovery -----------------------------------------------------------

  // Road 1: every plugin the engine is about to load. Also where "Off" bites.
  on('plugin.register', async ($, e, next) => {
    if (e.name === SELF) return next(e)
    // Read the saved flags, not the module's copy: at a reload this can run
    // before session.start has loaded them again.
    await loadFlags($)
    const isMod = e.provides.modules.length > 0
    const reg = await loadRegistry($)
    const isNew = remember(reg, e.name, {
      source: e.provenance,
      status: offSet.has(e.name) ? 'off' : 'on',
      isMod,
      drawsUi: e.uses.events.some(ev => ev === '*' || ev.startsWith('ui.')),
      description: await describeMod($, e.root),
    })
    await publish($, reg)
    if (isMod && isNew && Object.keys(reg).length > 1) {
      $.ui.toast(`Switchboard: new mod "${e.name}" added to the box`)
    }
    if (offSet.has(e.name)) return { refuse: 'switched off in Switchboard' }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Road 2: the session's plugin list changed (installed, reloaded, failed...).
  on('state.set', { plugin: 'engine', key: 'plugins' }, async ($, e, next) => {
    const out = await next(e)
    await sync($, true)
    return out
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    await loadFlags($)
    await $.command.register({
      name: 'switchboard',
      description: 'Open the Switchboard: every mod, with on/off and show/hide',
    })
    await sync($, true)
    const saved = await $.store.get('view')
    currentView = saved === 'mods' || saved === 'chat' || saved === 'browser' ? saved : 'agents'
    await update($, view, () => currentView)
    // One panel in every chat: Subagents and Mods, switched by the tabs on top.
    $.ui.open({ id: PANE, title: 'Switchboard' }).catch(() => undefined)
    // Elapsed times in the Subagents tab tick once a second.
    ticker?.cancel()
    ticker = $.clock.every(1000, () => {
      if (currentView !== 'mods') $.ui.invalidate('ui.render')
    })
    return next(e)
  })

  on('command.run', { command: 'switchboard' }, async ($, e) => {
    await sync($, true)
    // /switchboard browser (or agents, chat, mods) opens on that tab.
    const want = e.args.trim().toLowerCase()
    if (want === 'agents' || want === 'chat' || want === 'browser' || want === 'mods') await setView($, want)
    const opened = await $.ui.open({ id: PANE, title: 'Switchboard' })
    const n = (await read($, mods)).filter(isModEntry).length
    return {
      text: opened.isPlaced
        ? `Switchboard open: ${n} mods tracked.`
        : `Switchboard: ${n} mods tracked (${opened.reason}).`,
    }
  })

  // --- "Hidden": on, but out of sight -------------------------------------

  // Read from the session's atoms while drawing, so a press on the eye or the
  // switch redraws these sites at once: no reload, no new chat.
  const isGone = (offs: string[], hids: string[], who?: string) =>
    !!who && who !== SELF && (offs.includes(who) || hids.includes(who))

  // Its row above the prompt is left out of the band.
  on('ui.render', { component: 'AbovePromptList' }, async ($, e, next) => {
    const offs = await read($, off)
    const hids = await read($, hidden)
    if (offs.length === 0 && hids.length === 0) return next(e)
    return next({ ...e, props: { ...e.props, rows: e.props.rows.filter(r => !isGone(offs, hids, r.plugin)) } })
  })

  // Its open panes are blanked to one quiet line with a way back.
  on('ui.render', { component: 'Pane', plugin: '*' }, async ($, e, next) => {
    const who = e.plugin
    const offs = await read($, off)
    const hids = await read($, hidden)
    if (!who || !isGone(offs, hids, who)) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const isOff = offs.includes(who)
    return (
      <Box flexDirection="column" gap={1} padding={1}>
        <Text color="text-secondary">
          {title(who)} is {isOff ? 'switched off' : 'hidden'} in Switchboard.
        </Text>
        <Button
          key={`back-${who}`}
          label={isOff ? `Turn ${title(who)} on` : `Show ${title(who)}`}
          onPress={() => (isOff ? setOff($, who, false) : setHidden($, who, false))}
        />
      </Box>
    )
  }).catch(($, e, next) => next(e))

  // Its new panes don't open while hidden or off.
  on('ui.open', ($, e, next) => {
    const who = next.origin?.plugin
    if (who && isGone([...offSet], [...hiddenSet], who)) {
      return { value: { isPlaced: false, reason: `${who} is ${offSet.has(who) ? 'off' : 'hidden'} in Switchboard` } }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // --- the box -------------------------------------------------------------

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Svg } = $.ui.resolve(e) as any // Svg is absent on the terminal: guarded below
    const isTerminal = e.surface === 'terminal'
    const list = await read($, mods)
    const offList = new Set(await read($, off))
    const hidList = new Set(await read($, hidden))
    const modList = list.filter(isModEntry)

    const Row = (m: SwitchboardMod) => {
      const isOff = offList.has(m.name)
      const isHid = hidList.has(m.name)
      const name = title(m.name)
      const note =
        m.status === 'missing'
          ? m.folder?.includes('/dev-mods/') ? 'Made in another chat: it only loads there'
          : m.folder ? 'Loads from your next chat' : 'Not loaded in this chat'
        : m.status === 'failed' ? 'Failed to load'
        : isOff && m.status === 'on' ? 'Turns off at the next load'
        : undefined
      const eyeLabel = isHid ? `Show ${name}` : `Hide ${name}`
      const powLabel = isOff ? `Turn ${name} on` : `Turn ${name} off`

      return (
        <Box key={m.name} flexDirection="row" alignItems="center" gap={1}>
          {isTerminal ? null : (
            <Box flexShrink={0}>
              <Svg source={iconFor(m)} alt="" width={16} height={16} />
            </Box>
          )}
          <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0}>
            <Text weight="semibold" dimColor={isOff}>{name}</Text>
            {m.description ? <Text size="footnote" color="text-secondary" maxLines={1}>{m.description}</Text> : null}
            {note ? <Text size="footnote" color="text-warning">{note}</Text> : null}
            {m.status === 'missing' && !m.folder ? (
              <Box flexDirection="row">
                <Button key={`x-${m.name}`} label="Forget" plain dimColor onPress={() => forget($, m.name)} />
              </Box>
            ) : null}
          </Box>
          <Box flexDirection="row" alignItems="center" justifyContent="flex-end" gap={1} flexShrink={0}>
            {m.drawsUi === false ? null : isTerminal ? (
              <Button key={`eye-${m.name}`} label={isHid ? 'hidden' : 'shown'} dimColor={isHid} onPress={() => setHidden($, m.name, !isHid)} />
            ) : (
              <Button key={`eye-${m.name}`} label={eyeLabel} plain onPress={() => setHidden($, m.name, !isHid)}>
                <Svg source={eyeSvg(isHid)} alt={eyeLabel} width={23} height={24} />
              </Button>
            )}
            {isTerminal ? (
              <Button key={`pow-${m.name}`} label={isOff ? 'off' : 'on'} dimColor={isOff} onPress={() => setOff($, m.name, !isOff)} />
            ) : (
              <Button key={`pow-${m.name}`} label={powLabel} plain onPress={() => setOff($, m.name, !isOff)}>
                <Svg source={switchSvg(!isOff)} alt={powLabel} width={36} height={22} />
              </Button>
            )}
          </Box>
        </Box>
      )
    }

    const tab = await read($, view)
    const { value: live } = await $.state.get({ plugin: 'engine', key: 'plugins' })
    const hasWatch = (live ?? []).some(p => p.name === 'agent-watch' && p.state === 'enabled')
    const hasBrowser = (live ?? []).some(p => p.name === 'efficient-browser-use' && p.state === 'enabled')
    const hasInspector = (live ?? []).some(p => p.name === 'chat-inspector' && p.state === 'enabled')

    const Tabs = (
      <Box flexDirection="row" gap={1}>
        <Button
          key="tab-agents"
          label="Subagents"
          variant={tab === 'agents' ? 'primary' : 'secondary'}
          onPress={() => setView($, 'agents')}
        />
        <Button
          key="tab-chat"
          label="In this chat"
          variant={tab === 'chat' ? 'primary' : 'secondary'}
          onPress={() => setView($, 'chat')}
        />
        <Button
          key="tab-browser"
          label="Browser"
          variant={tab === 'browser' ? 'primary' : 'secondary'}
          onPress={() => setView($, 'browser')}
        />
        <Button
          key="tab-mods"
          label={`Mods (${modList.length})`}
          variant={tab === 'mods' ? 'primary' : 'secondary'}
          onPress={() => setView($, 'mods')}
        />
      </Box>
    )

    if (tab === 'browser') {
      let body
      if (hasBrowser) {
        try {
          const cols = Math.max(32, (Number(e.props?.bodyColumns) || 42) - 2)
          body = await $.ui.render({ plugin: 'efficient-browser-use', component: 'panel', props: { bodyColumns: cols } } as any)
        } catch {
          body = undefined
        }
      }
      return (
        <Box flexDirection="column" gap={1} paddingX={1} paddingY={1}>
          {Tabs}
          {body ?? (
            <Text color="text-secondary">
              {hasBrowser
                ? 'Efficient Browser Use could not draw here.'
                : 'Efficient Browser Use is not loaded in this chat. It loads in every new chat.'}
            </Text>
          )}
        </Box>
      )
    }

    if (tab === 'chat') {
      let body
      if (hasInspector) {
        try {
          body = await $.ui.render({ plugin: 'chat-inspector', component: 'panel', props: {} } as any)
        } catch {
          body = undefined
        }
      }
      return (
        <Box flexDirection="column" gap={1} paddingX={1} paddingY={1}>
          {Tabs}
          {body ?? (
            <Text color="text-secondary">
              {hasInspector
                ? 'Chat Inspector could not draw here.'
                : 'Chat Inspector is not loaded in this chat. It loads in every new chat.'}
            </Text>
          )}
        </Box>
      )
    }

    if (tab === 'agents') {
      let body
      if (hasWatch) {
        try {
          body = await $.ui.render({ plugin: 'agent-watch', component: 'panel', props: {} } as any)
        } catch {
          body = undefined
        }
      }
      return (
        <Box flexDirection="column" gap={1} paddingX={1} paddingY={1}>
          {Tabs}
          {body ?? (
            <Text color="text-secondary">
              {hasWatch
                ? 'Agent Watch could not draw here.'
                : 'Agent Watch is not loaded in this chat. It loads in every new chat.'}
            </Text>
          )}
        </Box>
      )
    }

    return (
      <Box flexDirection="column" gap={1} paddingX={1} paddingY={1}>
        {Tabs}
        {modList.length === 0 ? (
          <Text color="text-secondary">No mods yet. New mods appear here by themselves.</Text>
        ) : null}
        {modList.map(Row)}
        <Box flexDirection="column" marginTop={1}>
          <Text size="footnote" color="text-muted">
            Off means off in every chat. Hidden keeps it on but out of sight.
          </Text>
          <Button key="rescan" label="Rescan" plain dimColor onPress={() => sync($, true)} />
        </Box>
      </Box>
    )
  })
}
