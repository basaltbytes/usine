---
"@usine/core": minor
"@usine/api": minor
"@usine/orchestrator": patch
"@usine/server": minor
---

The web and desktop apps suggest the models of the chosen harness and the efforts of the chosen model, each effort with a description and the default one marked, and still accept any other text. A new agent starts with the default effort of its model. The suggestions come from one catalog, `@usine/core/agent/model-catalog`, which the new `GET /api/configuration/models` returns. It replaces `efforts` in the answer of `GET /api/configuration/capabilities`.
