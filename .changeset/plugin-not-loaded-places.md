---
"@usine/api": patch
"@usine/config": patch
"@usine/core": patch
"@usine/orchestrator": patch
"@usine/server": patch
---

A loop on a stream of a plugin that isn't loaded shows **Plugin not loaded** instead of a list of registered streams, with the new `stage` `plugin` in its `ConfigFileError`. `usine status` and `usine plugin list` show the plugins that aren't loaded, and `usine config export` names the loops and supervisor rules that it leaves out.
