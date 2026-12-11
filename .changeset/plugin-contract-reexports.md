---
"@usine/plugin": patch
---

A plugin can import `@usine/plugin` alone. `@usine/plugin/stream` re-exports the CEL environment of a stream (`Environment`, `ObjectType`, `ObjectField`, `TypeReference`, and `Variable`), and `@usine/plugin/source` re-exports `ItemKey` and `RepositoryName`, which a source needs to build an observation.
