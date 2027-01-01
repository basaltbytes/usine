---
"@usine/engine": minor
---

`@usine/engine/local-sqlite` exports `pendingMigrations`, which returns the migrations that an existing runtime store doesn't have yet and the version that last opened it, and `recordStoreVersion`, which records that version.
