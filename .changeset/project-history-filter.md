---
"@usine/server": minor
---

A project's **Settings > History** now lists every revision that changed the project, 50 at a time, where it listed only the project's changes among the instance revisions loaded so far. It includes a deleted role binding that was scoped to the project and a change to a repository that the project had at that revision. `GET /api/configuration/revisions` takes a `project` query parameter that returns those revisions, alone or with `kind` and `identifier`, with the same `before` cursor and the same access rule as the other filters. The supervisor's refusal of a role binding write or a revert now refers to **Settings > Access** and **Settings > History**.
