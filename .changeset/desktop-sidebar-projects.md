---
"@usine/server": minor
---

The desktop app's sidebar is organized by project. Each project lists its runs, then **All tasks**, **Board**, **Loops**, and **Settings**, and replaces the **Running** section. A folded project shows how many entries need you and how many runs are in progress. **Instance** stays at the bottom and folds. In the `layout` object of `config.json`, remove `running` from the `sidebar` list and move `instance` to the new `sidebar.bottom` list. The plugin contract is now `0.8`, so a plugin with `"contract": "0.7"` in its `plugin.json` is refused until you change that line.
