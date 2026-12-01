---
"@usine/server": patch
---

`usine up` now refuses an instance folder in the macOS temporary folder, which the process sees under `/private/var/folders`, unless you pass `--allow-volatile-instance`. The volatile-folder check also refuses a folder under the real path of a `$TMPDIR` that is a symlink.
