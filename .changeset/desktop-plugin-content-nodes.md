---
"@usine/server": minor
---

In the desktop app, `init.js` and plugins can draw tables, Markdown, code, and diffs with `ui.table`, `ui.markdown`, `ui.code`, and `ui.diff`. The plugin contract is now `0.6`, so a plugin with `"contract": "0.5"` in its `plugin.json` is refused until you change that line.
