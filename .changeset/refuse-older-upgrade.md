---
"@usine/server": patch
---

`usine upgrade <version>`, `usine upgrade --channel <channel>`, and `POST /api/upgrade` refuse a release older than the installed one and change nothing. The message links to the guide for restoring a backup.
