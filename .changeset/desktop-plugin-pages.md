---
"@usine/server": minor
---

In the desktop app, `init.js` and plugins can add a page, drawn from the same parts as a card, and the command palette and the command `page.open` open it. The plugin contract is now `0.5`, so a plugin starts only after you change `"contract": "0.4"` in its `plugin.json`, and a plugin with the ID `page` also needs another ID.
