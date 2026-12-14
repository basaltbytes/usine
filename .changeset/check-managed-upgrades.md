---
"@usine/api": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

Instance admins can send `POST /api/upgrade/check` (`operator.checkUpgrade`) to refresh the available release in Settings and `GET /api/upgrade` before the next scheduled check. The request returns the updated status without starting an installation.
