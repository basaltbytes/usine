---
"@usine/engine": minor
---

`@usine/engine/local-sqlite` exports `pendingMigrations`, which returns the migrations that an existing runtime store doesn't have yet and the version that last migrated it, and `recordStoreVersion`, which records that version. `isCurrentBackup` returns whether a file is an undamaged copy of the store as it is now.
