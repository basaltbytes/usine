---
"@usine/server": minor
---

`usine up` backs up the runtime store to `.usine/backups/` before it migrates it, keeps the two newest of these backups, and stops without a change if it can't write one. After you install a release with new migrations, run `usine up` before `usine config`, which otherwise stops.
