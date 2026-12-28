---
"@usine/server": patch
---

In the desktop app, the calls of a script in one frame share its limit of 100 ms: its listeners, status bar entries, timers, and the commands that it runs from code. A script can have at most 64 listeners and 32 status bar entries. The app leaves out one more and says so in the script's log, and refuses a `plugin.json` that declares more entries. The commands `sidebar.fold` and `sidebar.unfold` run only for a group that the sidebar has, so a script or a key no longer saves other text in `config.json`.
