---
"@usine/api": minor
"@usine/config": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

The configuration editor asks the server to read, check, and write its drafts. `POST /api/configuration/entities/:kind/:identifier/draft` reads a draft as text or form JSON without storing it and returns it in both forms with the problems of its schema, and `GET /api/configuration/templates/:kind/:identifier` returns the draft that a new entity starts from. `GET /api/configuration/capabilities` adds the entity kinds that have a form, the streams that a loop can listen to with their settings and CEL environment, the worker kinds, and the providers that take an API key. `GET /api/configuration/revisions/:number` returns each change's text, and its `project` query parameter keeps the changes to that project. In the web UI, a save is one request whose refusal shows each problem at its field, and every form shows the problems of its draft as the person types. `@usine/config` adds `formatConfigurationForm`, `checkConfigurationDraft`, and `parseConfigurationDraft`, and `@usine/api/configuration` adds `ConfigurationDraft`, `ConfigurationDraftView`, `ConfigurationCapabilitiesView`, `StreamView`, `ConfigurationRevisionDetailView`, and `FlowLoopJson`.
