export type TodoItem = { content: string; status: 'pending' | 'in_progress' | 'completed' }
export type Activity = {
  todoTitle?: string
  todos: TodoItem[]
  /** server -> tool -> calls */
  connectors: Record<string, Record<string, number>>
  /** built-in tool -> calls */
  tools: Record<string, number>
  skills: string[]
  filesRead: string[]
  filesWritten: string[]
  /** tools running now: tool_use_id -> label */
  running: Record<string, string>
  total: number
  /** server id -> display name inferred from its tools */
  names: Record<string, string>
}

declare module 'claude-code' {
  interface PluginComponents {
    'chat-inspector': { panel: Record<string, never> }
  }
  interface PluginState {
    'chat-inspector': {
      activity: Shaped<Activity>
      collapsed: string[]
    }
  }
}
