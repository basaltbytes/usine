---
"@usine/orchestrator": minor
---

GitHub polling and schedule ticks run as the bundled `github` and `schedule` plugins. `PluginRegistry.layer(plugins)` (`@usine/orchestrator/plugins/registry`) checks the plugins at startup and provides the stream catalog, and `bundledPluginRegistry` (`@usine/orchestrator/runtime`) registers the bundled ones. `Orchestrator.run` runs `PluginSupervisor`, which builds each plugin's layer with its host services and restarts a plugin that fails, with backoff, while the others keep running. `TriggerSources` (`@usine/orchestrator/plugins/supervisor`) asks a plugin's source to re-read a repository or an item and calls its handlers with a time limit. A plugin's failures are built from its message catalog and kept in `SourceFailures`. `@usine/orchestrator/polling-triggers` no longer exports `PollingTriggers`, `@usine/orchestrator/schedule-triggers` is removed, and the GitHub cursors move under `plugin:github:`.
