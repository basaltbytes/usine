---
"@usine/server": minor
---

In the desktop app, `init.js` and plugins can add a section to the inspector of an agent or a worker, drawn from the same parts as a card. The plugin contract is now `0.4`, so a plugin with `"contract": "0.3"` starts only after you change that line in its `plugin.json`.
