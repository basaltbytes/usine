---
"@usine/api": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

`GET /api/configuration/plugins` returns the instance's plugins. Each plugin has its package, version, contract level, adapter, load status, whether it runs, its last preflight, and its manifest. The manifest holds the settings schema, the secrets with whether each variable is set and never a value, the egress hosts, the streams, a sentence for each `uses` and `factoryEvents` entry, and the operations with the right each needs. The response also has the sentences about trust and agents' tokens. `POST /api/plugins/:name/preflight` runs a plugin's preflight on demand for an instance admin, answers an unknown name with HTTP 404 `plugin.not_found`, and answers HTTP 503 `usine.unavailable` with the `feature` `plugins`, "No plugin runs until the server's runtime starts.", before the runtime starts its plugins. `OperatorPlugins` (`@usine/orchestrator/operator`) serves both, and the OpenAPI document lists them.
