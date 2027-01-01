---
"@usine/api": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

The supervisor and MCP clients read a long agent persona, loop prompt, or configuration revision in pages, with the new tools `configurationEntityText` (`GET /api/configuration/entities/:kind/:identifier/text`) and `configurationRevisionChanges` (`GET /api/configuration/revisions/:number/changes`). They replace the tools `configurationEntity` and `configurationRevision`, whose routes stay; add the new operations to a token that lists the old ones.
