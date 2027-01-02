---
"@usine/api": patch
"@usine/config": patch
"@usine/core": patch
"@usine/orchestrator": patch
"@usine/server": patch
---

A loop on a stream of a plugin that isn't loaded shows **Plugin not loaded** and `The plugin of sentry.issue isn't loaded.` instead of a list of registered streams. `usine status` and `usine plugin list` show the plugins that aren't loaded, and `usine config export` names the loops and supervisor rules that it leaves out. The `stage` of a `ConfigFileError` can now be `plugin`.
