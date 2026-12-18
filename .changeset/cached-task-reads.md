---
"@usine/orchestrator": patch
"@usine/server": patch
---

Task pages, history, run lists, and pull request merge checks reuse the cached project board. Opening a task loads item details and run history only for the members of its card.
