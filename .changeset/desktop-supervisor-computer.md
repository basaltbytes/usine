---
"@usine/server": minor
---

The desktop app runs your conversations with the supervisor on your computer. On a remote connection, **Settings…** has a **Supervisor** section with the switch **Run my conversations on this computer**. The app then keeps `usine computer` running while it's open, and asks before it quits during a conversation. The section shows whether Claude Code and Codex are installed, current, and signed in, and helps you fix what's missing. You can sign in from the app. It also has the computer's name, the path of each agent, the default agent, model, and effort, and the list of your computers.

The message box has the same **Runs on** control as the web UI, with **This computer** among the places. Conversations have the same lines and buttons for an answer that waits for a computer, lost its connection, or reached a usage limit. Each action is a command for the palette, `keymap`, and scripts. The `layout` entry `supervisor` under `app_settings` places the section, and **Settings…** now shows on Linux too.
