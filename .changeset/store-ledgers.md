---
"@usine/config": minor
"@usine/durable": minor
"@usine/engine": minor
"@usine/orchestrator": minor
---

The SQLite store subpaths export their migration ledger: its table and the names of its migrations. Pass these ledgers to `pendingMigrations` of `@usine/engine/local-sqlite` to check a whole runtime store.
