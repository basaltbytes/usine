---
"@usine/core": minor
"@usine/api": minor
"@usine/orchestrator": patch
"@usine/server": minor
---

The web and desktop apps suggest the models of the chosen harness and the efforts of the chosen model, with a description and a **Default** mark where the catalog has them, and a new agent starts with the default effort of its model. The new `GET /api/configuration/models` returns the catalog, `@usine/core/agent/model-catalog`, and replaces `efforts` in `GET /api/configuration/capabilities`.
