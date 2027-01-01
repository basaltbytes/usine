---
"@usine/server": minor
---

`usine up` backs up the runtime store to `.usine/backups/` before it migrates it, and keeps the two newest of these backups. If it can't write the backup, it stops and leaves the store unchanged. `usine config` stops on a store of an older version until `usine up` has migrated it.
