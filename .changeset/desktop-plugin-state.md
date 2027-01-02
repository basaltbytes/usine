---
"@usine/server": minor
---

In the desktop app, a plugin or `init.js` can draw a switch with `ui.switch`, and `state` keeps its value when you save the script. The plugin contract is now `0.11`, so a plugin with `"contract": "0.10"` in its `plugin.json` is refused until you change that line.
