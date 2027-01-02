---
"@usine/server": minor
---

In the desktop app, `init.js` can read data from another service, such as a status page or a build server, with `http.fetch`. The plugin contract is now `0.8`, so a plugin with `"contract": "0.7"` in its `plugin.json` is refused until you change that line.
