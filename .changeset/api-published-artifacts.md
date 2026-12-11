---
"@usine/api": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

`@usine/api` publishes its contract as two files in its npm tarball: `openapi.json`, the OpenAPI document of the API, whose `info.version` is the package's version, and `messages/en.json`, the core's message catalog, where each code has its ICU MessageFormat `message`, its `title` when a notice uses it, and the JSON Schema of its `data`. `@usine/api/openapi` builds the document with `operatorOpenApi(version)`, and `@usine/api/permissions` holds the permission of every operation, which move from the server and from `@usine/orchestrator/operator/http`; `@usine/api/catalog` exports `MessageCatalogJson` and `messageCatalogJson`. A running instance serves `GET /api/catalog/messages` (permission `read`), in the new `catalog` group: the same format, with the codes of the core and of every loaded plugin. `GET /api/openapi.json` serves the document at the version of the `@usine/api` that the instance runs with. The repository no longer commits the OpenAPI document: CI compares the packed files with those of the latest `@usine/api` on npm, and fails when they differ without a minor bump of `@usine/api` in the pending changesets.
