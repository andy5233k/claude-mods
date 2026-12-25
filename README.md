# claude-mods

Mods for the Claude Code desktop app. They add panels and bars to Claude's own interface, and all of them sit together in one **Switchboard** panel beside the chat.

| Mod | What it does | Command |
| --- | --- | --- |
| **Switchboard** | One panel that lists every mod, with an on/off switch and a show/hide eye for each. New mods appear in it by themselves. Tabs show the other mods' views: **Subagents**, **In this chat**, **Browser** and **Mods**. | `/switchboard` |
| **Agent Watch** | Live cards for each subagent Claude starts: task, model, tokens, elapsed time, the step it's on, and its result. | `/agent-panel` |
| **Chat Inspector** | An "In this chat" view of the to-dos, connectors, tools, context files, skills and files Claude has used. | `/in-this-chat` |
| **Usage Bar** | A bar above the prompt showing how much of your plan's 5-hour and weekly limits you've used. | (always on) |

## Install

In Claude Code, add this repository as a marketplace, then install the mods you want:

```
/plugin marketplace add andy5233k/claude-mods
/plugin install switchboard@claude-mods
/plugin install agent-watch@claude-mods
/plugin install chat-inspector@claude-mods
/plugin install usage-bar@claude-mods
/reload-plugins
```

Then type `/switchboard`. Each mod also works on its own: without the Switchboard, Agent Watch and Chat Inspector open their own panels.

## Browser tab

The Switchboard's **Browser** tab shows [Efficient Browser Use](https://www.benai.co) by Ben AI, which shrinks the screenshots Claude takes while it drives a browser. It is not part of this repository. Install it from its maker, and the tab fills in by itself.

## How they were made

Every mod here was built by describing it to Claude in Claude Code. Each one is a folder with a `plugin.json`, a hooks module (`hooks/register.tsx`) and its tests. Run `claude plugin validate plugins/<mod>` and `claude plugin test plugins/<mod>` to check one.

## License

MIT
