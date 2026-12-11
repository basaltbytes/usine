---
"@usine/api": minor
"@usine/server": minor
---

`detail` (`GET /api/runs/:runId`) no longer takes the transcript cursors `after`, `before`, and `attempt`, so its MCP tool takes `runId` only; read a transcript with `runTranscript`, or the run's page with `GET /api/views/runs/:runId`. No operation description names the `X-Usine-View` header any more. `usine status`, `stop`, `restart`, and `upgrade` read the views only, so against an instance of an older release, `usine restart` and `usine upgrade` run without checking its running attempts and gateway variables, and each command says so.
