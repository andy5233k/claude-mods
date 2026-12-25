export type Task = { prompt: string; description: string; type: string; color: number }
export type Activity = { current?: string; lines: string[]; steps: number }
export type Outcome = { status: 'completed' | 'failed' | 'stopped'; text: string; endedAt: number }

declare module 'claude-code' {
  interface PluginComponents {
    'agent-watch': { panel: Record<string, never> }
  }
  interface PluginState {
    'agent-watch': {
      tasks: Shaped<Record<string, Task>>
      activity: Shaped<Record<string, Activity>>
      outcomes: Shaped<Record<string, Outcome>>
      expanded: Shaped<Record<string, boolean>>
      showFinished: boolean
    }
  }
}
