---
"@usine/server": patch
---

Setup and **Configuration > Settings** now report a local Claude Code login that macOS keeps in the Keychain. The status and disconnect commands pass `USER` to Claude Code and set `CLAUDE_CONFIG_DIR` only when the orchestrator has it, which is the environment an attempt's child gets. **Connect Claude** and `usine login claude` also recognize the `https://claude.ai/oauth/authorize` sign-in address that newer Claude Code versions print, so sign-in no longer waits at **Starting sign-in**.
