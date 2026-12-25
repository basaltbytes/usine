---
"@usine/api": minor
"@usine/engine": minor
"@usine/core": minor
"@usine/github": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

usine keeps a log of what the factory does: runs and their attempts, checks, label changes, board moves, issues and pull requests, and loop pauses, each with who caused it. `GET /api/activity` reads it page by page, with filters for the category, project, item, run, and failures, and MCP clients and the supervisor get it as the `activity` tool. An entry is kept for 90 days, and an upgrade fills the log from the runs, approvals, board moves, and merges that the database already has. The change stream announces each entry with the new kind `activity-entry`; a client built before it treats the kind as unknown and reads everything again. `GET /api/projects/:project/checks/:repository/:head` reads the single checks of a commit from GitHub. `@usine/core/activity`, `@usine/engine/activity`, and `@usine/api/activity` are new, `ItemActivity` in `@usine/engine/item-projection` turns the change of an item into entries, `BoardMoveRecord` has `movedBy`, `writer`, and `answer`, `BoardMoves.record` returns the ID of the move for the new `BoardMoves.answer`, which also adds the entry of an accepted move, `LoopLabelRecord` has `state`, and `GitHubChecks` has `all`.
