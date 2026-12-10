---
"@usine/api": minor
"@usine/core": minor
"@usine/orchestrator": minor
"@usine/github": minor
"@usine/server": minor
---

Every need on `/api/overview` arrives complete: `attention` is the key that a dismissal records, `projects` lists the projects that it affects among those the reader can read, and `notice` carries its code, data, severity, title, sentence, and the buttons that open its fix, so a client draws a need of any kind without its own copy. The server writes the text of each need kind, and a GitHub token entry, a GitHub access entry whose problem names no repository, and failing access checks affect every project, so for an instance admin every project shows that it needs you while one lasts. A project's status counts only the needs that the reader receives. `GET /api/github/access`, `POST /api/github/access/check`, and setup answer each access problem as `{ problem, notice }` (`AccessProblemEntry` in `@usine/api/github`). After a dismissal, Needs attention moves the entry at once and the project badges follow the next overview read. `FIX_GITHUB_ACCESS_GUIDE` moves from `@usine/github/diagnosis` to `@usine/core/github-identity`.
