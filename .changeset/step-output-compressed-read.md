---
"@usine/engine": minor
---

`StepOutputStore.readCompressed` returns an output's metadata and its stored gzip body without decoding it, only for a succeeded attempt. `decompress` decodes that body to its JSON text, and fails with `EnginePersistenceError` for a corrupt body.
