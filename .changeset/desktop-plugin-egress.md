---
"@usine/server": minor
---

A desktop plugin can name the hosts for its requests under `egress` in its `plugin.json`. The app checks the field but doesn't send requests of plugins yet. The plugin contract is now `0.10`, so a plugin with `"contract": "0.9"` in its `plugin.json` is refused until you change that line.
