---
"@usine/server": minor
---

`usine computer <instance-url>` runs your supervisor turns on your own computer, with the Claude Code or Codex sign-in that you use there. The instance keeps the conversation, runs the tools, and asks for the same permissions. On your computer, Claude Code reads only the conversation's folder. Codex can't write files or reach the network, but it can read any file that you can read, and everyone who can read the conversation sees the answer. Neither uses an API key from your shell, or the settings, hooks, rules, and MCP servers that you configured for it. Only a browser session or a token with all of your access can run a turn on your computer, or rename, check, or remove it.

A turn for a computer that isn't connected, or that already runs 16 turns, waits until the computer takes it or a member moves the turn to the instance. The web UI and the desktop app show the turns that wait for a computer, with **Cancel turn**, and when a usage limit resets.
