---
"@usine/plugin-github": patch
"@usine/server": patch
---

The board recovers missed GitHub issue closures on the first poll after startup and during periodic open-issue checks. The GitHub plugin fetches the latest issue, records its close time, and reevaluates its loops even when GitHub reports no repository changes.
