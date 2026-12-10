---
"@usine/plugin-github": minor
"@usine/orchestrator": minor
"@usine/server": patch
---

The `github` plugin moves to its own package, `@usine/plugin-github`, which depends on `@usine/plugin`, `@usine/core` and `@usine/github` only and reaches GitHub through the `github` host service. Its root entry exports the plugin as default, with its stream descriptors, settings schema and settings check. The orchestrator registers the `github` and `schedule` plugins in its composition root: `@usine/orchestrator/shipped-plugins` replaces `@usine/orchestrator/plugins/bundled` and exports `shippedPlugins`, `shippedStreams`, `shippedStreamCatalog` and `configuredPluginSettings`, and `@usine/orchestrator/polling-triggers` is removed. A plugin's layer and its settings check run with their host services and the optional services that their manifest lists only, and no service of the core.
