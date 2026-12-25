import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'switchboard',
  component: 'Pane',
  requestId: 'switchboard',
  props: {
    title: 'Switchboard',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const LIVE = [
  { name: 'context-gauge', scope: 'user', state: 'enabled' },
  { name: 'cache-clock', scope: 'session', state: 'enabled' },
] as const

const GAUGE = [{ name: 'gauge', description: '', source: 'plugin', plugin: 'context-gauge' }]

function engine(on: any, store: Record<string, unknown>, live: readonly unknown[], commands: unknown[] = GAUGE) {
  if (!('view' in store)) store.view = 'mods'
  on('command.register', () => ({ value: { command: 'switchboard' } }))
  on('command.list', () => ({ value: commands }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('fs.read', () => ({ value: JSON.stringify({ description: 'A brand new mod' }) }))
  on('store.get', (_: any, e: any) => ({ value: store[e.key] }))
  on('store.set', (_: any, e: any) => { store[e.key] = e.value; return { value: undefined } })
  on('state.get', (_: any, e: any, next: any) =>
    e.plugin === 'engine' && e.key === 'plugins' ? { value: { value: live, version: 1 } } : next(e))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
}

test('every live mod is listed, and a mod that appears later is added by itself', async ($, on) => {
  const store: Record<string, unknown> = {}
  const live: unknown[] = [...LIVE]
  engine(on, store, live)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(Object.keys(store.registry as object).sort()).toEqual(['cache-clock', 'context-gauge'])

  // A new mod is installed mid-chat; the box picks it up without being told.
  live.push({ name: 'helper-desk', scope: 'session', state: 'enabled' })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'rescan' })
    expect((await ui.find({ type: 'Text', text: /^Helper Desk$/ }))?.text).toBe('Helper Desk')
    await ui.unmount()
  }

  // It disappears from the session: still listed, never lost.
  live.splice(0, live.length, LIVE[0])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'rescan' })
  expect((store.registry as any)['helper-desk'].status).toBe('missing')
  expect((await ui.find({ type: 'Text', text: /Not loaded in this chat/ }))).toBeTruthy()
  await ui.unmount()
})

test('Off and Hidden are remembered across chats', async ($, on) => {
  const store: Record<string, unknown> = {}
  engine(on, store, LIVE)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'pow-cache-clock' })
  await ui.press({ key: 'eye-context-gauge' })
  expect(store.off).toEqual(['cache-clock'])
  expect(store.hidden).toEqual(['context-gauge'])
  expect((store.registry as any)['cache-clock'].status).toBe('off')
  await ui.unmount()
})

test('skill packs and the engine built-ins are left out; only mods are shown', async ($, on) => {
  const store: Record<string, unknown> = {}
  engine(on, store, [
    ...LIVE,
    { name: 'impeccable', scope: 'session', state: 'enabled' },
    { name: 'cc-plugin-verbs', scope: 'builtin', state: 'enabled' },
  ], [...GAUGE, { name: 'impeccable:impeccable', description: '', source: 'plugin', plugin: 'impeccable' }])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Context Gauge$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^Impeccable$/ })).toBeFalsy()
  expect(await ui.find({ type: 'Text', text: /Cc Plugin Verbs/ })).toBeFalsy()
  await ui.unmount()
})

test('the switch reloads the mods at once; the eye is saved for every chat', async ($, on) => {
  const store: Record<string, unknown> = {}
  engine(on, store, LIVE)
  const ran: string[] = []
  on('command.run', (_: any, e: any) => { ran.push(e.command); return { text: '' } })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const box = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await box.press({ key: 'eye-context-gauge' })
  expect(store.hidden).toEqual(['context-gauge'])
  expect(ran).not.toContain('reload-plugins')

  await box.press({ key: 'pow-context-gauge' })
  expect(store.off).toEqual(['context-gauge'])
  expect(ran).toContain('reload-plugins')

  await box.press({ key: 'pow-context-gauge' })
  expect(store.off).toEqual([])
  expect(ran.filter(c => c === 'reload-plugins').length).toBe(2)
  await box.unmount()
})

test('a mod made in another chat is found on disk and listed', async ($, on) => {
  const store: Record<string, unknown> = { view: 'mods' }
  on('command.register', () => ({ value: { command: 'switchboard' } }))
  on('command.list', () => ({ value: [] }))
  on('ui.toast', () => ({ value: undefined }))
  on('store.get', (_: any, e: any) => ({ value: store[e.key] }))
  on('store.set', (_: any, e: any) => { store[e.key] = e.value; return { value: undefined } })
  on('state.get', (_: any, e: any, next: any) =>
    e.plugin === 'engine' && e.key === 'plugins' ? { value: { value: [], version: 1 } } : next(e))
  on('fs.list', (_: any, e: any) => {
    const p = String(e.path ?? '').replace(/\\/g, '/')
    if (p.endsWith('/.claude/dev-mods')) return { value: [{ name: 'chat-a', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] }
    if (p.endsWith('/dev-mods/chat-a')) return { value: [{ name: 'agent-watch', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] }
    return { value: [] }
  })
  on('fs.read', (_: any, e: any) => {
    const p = String(e.path).replace(/\\/g, '/')
    if (p.endsWith('agent-watch/.claude-plugin/plugin.json')) return { value: JSON.stringify({ name: 'agent-watch', description: 'A live panel of each subagent' }) }
    if (p.endsWith('agent-watch/hooks/hooks.json')) return { value: JSON.stringify({ modules: ['./register.tsx'] }) }
    if (p.endsWith('agent-watch/hooks/register.tsx')) return { value: "on('ui.render', ...)" }
    throw new Error('missing')
  })
  on('env.get', (_: any, e: any) => ({ value: e.name === 'HOME' || e.name === 'USERPROFILE' ? '/home/test' : undefined }))
  on('clock.every', () => ({ value: undefined }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const entry = (store.registry as any)?.['agent-watch']
  {
    expect(entry.status).toBe('missing')
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect(await ui.find({ type: 'Text', text: /^Agent Watch$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Made in another chat/ })).toBeTruthy()
    await ui.unmount()
  }
  expect(entry).toBeTruthy()
})

test('the panel opens on Subagents and the tabs switch views', async ($, on) => {
  const store: Record<string, unknown> = { view: 'agents' }
  engine(on, store, LIVE)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Agent Watch is not loaded/ })).toBeTruthy()
  await ui.press({ key: 'tab-mods' })
  expect(store.view).toBe('mods')
  expect(await ui.find({ type: 'Text', text: /^Context Gauge$/ })).toBeTruthy()
  await ui.press({ key: 'tab-chat' })
  expect(store.view).toBe('chat')
  expect(await ui.find({ type: 'Text', text: /Chat Inspector is not loaded/ })).toBeTruthy()
  await ui.press({ key: 'tab-browser' })
  expect(store.view).toBe('browser')
  expect(await ui.find({ type: 'Text', text: /Efficient Browser Use is not loaded/ })).toBeTruthy()
  await ui.press({ key: 'tab-agents' })
  expect(store.view).toBe('agents')
  await ui.unmount()
})
