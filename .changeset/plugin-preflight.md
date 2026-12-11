---
"@usine/plugin": minor
---

A plugin's layer can provide a preflight with `preflight(check)` from `@usine/plugin/preflight`. The check ends `Passed`, `Degraded`, or `Failed` with findings, each a code of the plugin's message catalog and its data, that name what to fix.
