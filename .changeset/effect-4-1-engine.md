---
"@usine/engine": minor
---

Requires `effect` 4.1.7 instead of 4.0.6, and depends on `@effect/platform-node`, `@effect/platform-node-shared`, and `@effect/sql-sqlite-node` 4.1.7 ([#1537](https://github.com/basaltbytes/usine/pull/1537)). `layerWithDatabase` and `runIdFor` require `Digest` from `effect/crypto` instead of `Crypto`. The layers of `@usine/engine/local-sqlite` provide `Digest` themselves, so their requirements don't change.
