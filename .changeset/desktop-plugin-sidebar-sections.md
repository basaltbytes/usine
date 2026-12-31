---
"@usine/server": minor
---

In the desktop app, `init.js` and plugins can add a section to the sidebar: a heading with items that have an icon, a detail or a count, and a command. The plugin contract is now `0.3`, so a plugin with `"contract": "0.2"` starts only after you change that line in its `plugin.json`.
