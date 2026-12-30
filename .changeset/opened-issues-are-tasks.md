---
"@usine/api": minor
"@usine/engine": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

An issue that a run opened is a task as soon as usine reads the issue from GitHub: **Tasks** lists it with that run, its status, time, and cost, and names the item that the run came from. **Runs without a card** shows the name of each run's item instead of its key, and links to the issues that the run opened. The task views have `openings`, and the overview and board views have `uncardedRuns`, which replaces `cardedItemKeys`. In `@usine/engine/run-reader`, `RunReader.openingRuns` replaces `issueOrigin`.
