import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'chat-inspector',
  component: 'Pane',
  requestId: 'chat-inspector',
  props: {
    title: 'In this chat',
    isFocused: false,
    bodyColumns: 50,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

test('the pane shows to-dos, connectors, tools, files and skills', async ($, on) => {
  on('command.register', () => ({ value: { command: 'in-this-chat' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: {} }))
  const usage = {
    window: {},
    context: {
      breakdown: { memoryFiles: [{ path: '/proj/CLAUDE.md', type: 'Project', tokens: 10 }], percentage: 12 },
    },
  }
  on('session.usage', () => ({ value: usage as never }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({
    tool: 'TodoWrite',
    todos: [
      { content: 'Find the call', status: 'completed', activeForm: 'x' },
      { content: 'Write the brief', status: 'in_progress', activeForm: 'x' },
    ],
  } as never)
  await $.tool.call({ tool: 'mcp__ccd_turn__update_plan', advance: true } as never)
  await $.tool.call({ tool: 'mcp__gmail__get_thread', id: '1' } as never)
  await $.tool.call({ tool: 'mcp__gmail__get_thread', id: '2' } as never)
  await $.tool.call({ tool: 'Read', file_path: '/proj/sales/pricing.md' } as never)
  await $.tool.call({ tool: 'Write', file_path: '/proj/brief.md', content: 'x' } as never)
  await $.tool.call({ tool: 'Skill', skill: 'call-prep' } as never)

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Button', text: /2 of 2/ }))?.text).toBe('2 of 2')
    expect((await ui.find({ type: 'Text', text: /Gmail/ }))?.text).toBe('Gmail')
    expect((await ui.find({ type: 'Text', text: /^calls$/ }))?.text).toBe('calls')
    expect(await ui.find({ type: 'Text', text: /update_plan/ })).toBeUndefined()
    expect((await ui.find({ type: 'Text', text: /pricing\.md/ }))?.text).toBe('pricing.md')
    expect((await ui.find({ type: 'Text', text: /brief\.md/ }))?.text).toBe('brief.md')
    expect((await ui.find({ type: 'Text', text: /call-prep/ }))?.text).toBe('/call-prep')
    expect((await ui.find({ type: 'Text', text: /CLAUDE\.md/ }))?.text).toBe('CLAUDE.md')
    await ui.unmount()
  }
})
