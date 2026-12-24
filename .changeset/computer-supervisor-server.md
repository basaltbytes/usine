---
"@usine/server": minor
---

`usine computer <instance-url>` runs your supervisor turns on your own computer, with the Claude Code or Codex sign-in that you use there. The instance keeps the conversation, runs the tools, and asks for the same permissions. On your computer, Claude Code reads only the conversation's folder; Codex can't write files or reach the network, but can read other files. Neither uses an API key from your shell. A turn for a computer that isn't connected waits until it connects or a member moves the turn to the instance. The web UI shows the turns that wait for a computer, and when a usage limit resets.
