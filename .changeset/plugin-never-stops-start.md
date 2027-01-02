---
"@usine/api": patch
"@usine/config": patch
"@usine/orchestrator": patch
"@usine/server": patch
---

An instance starts when one of its installed plugins doesn't load or refuses its stored entry, also when a supervisor rule listens to that plugin: the rule shows **Not loaded** and works again once the plugin loads. `usine plugin remove` refuses while a supervisor rule listens to the plugin, and when the stored configuration can't be read, the message names each problem. In `@usine/config`, the plugin catalog that `makeConfigParser` takes now requires `loaded`, the names of the loaded plugins.
