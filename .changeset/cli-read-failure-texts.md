---
"@usine/server": patch
---

A `plugins/package.json` that isn't valid JSON is now the reason that its plugins aren't loaded, and `usine plugin list` says that it could not read the file. The backup of a database that doesn't record its version has no version in its name, and `usine config export` no longer says `Nothing changed` on a database from an older version.
