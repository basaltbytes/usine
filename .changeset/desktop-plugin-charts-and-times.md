---
"@usine/server": minor
---

In the desktop app, `init.js` and plugins can draw charts with `ui.meter`, `ui.sparkline`, and `ui.bars`, and times that count with `ui.elapsed` and `ui.relativeTime`, and can read the time of each worker's last preflight from `data.overview()`. The plugin contract is now `0.7`, so a plugin with `"contract": "0.6"` in its `plugin.json` is refused until you change that line.
