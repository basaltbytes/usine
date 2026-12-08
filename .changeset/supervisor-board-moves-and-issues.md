---
"@usine/core": patch
"@usine/github": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

A supervisor turn's board move is checked before usine asks a member: an unknown or read-only lane, or an item that isn't on the board, fails the tool call, and the error lists the lanes that accept moves. A move also accepts the name of a lane when one writable lane has it. The outcome of a failed request shows the operation's error message instead of the HTTP status.

`POST /api/projects/{owner}/{repository}/issues` creates an issue in a project repository as the instance's GitHub identity, with the labels of an optional lane. It needs `operate` on the project, and a member allows each call.
