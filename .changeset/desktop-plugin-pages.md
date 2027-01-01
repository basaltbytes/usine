---
"@usine/server": minor
---

In the desktop app, `init.js` and plugins can add a page, drawn from the same parts as a card. The command `page.open` and the command palette open it. The plugin contract is now `0.5`, so a plugin with `"contract": "0.4"` starts only after you change that line in its `plugin.json`.
