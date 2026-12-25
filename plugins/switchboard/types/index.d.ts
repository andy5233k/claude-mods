export type SwitchboardMod = {
  name: string
  description: string
  command?: string
  isMod?: boolean
  drawsUi?: boolean
  folder?: string
  source: string
  status: 'on' | 'off' | 'failed' | 'missing'
  firstSeen: number
  lastSeen: number
}

declare module 'claude-code' {
  interface PluginState {
    switchboard: {
      mods: Shaped<SwitchboardMod[]>
      off: Shaped<string[]>
      hidden: Shaped<string[]>
      view: 'agents' | 'chat' | 'browser' | 'mods'
    }
  }
}
