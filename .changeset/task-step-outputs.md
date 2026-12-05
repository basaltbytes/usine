---
"@usine/server": minor
---

The task page opens on a **Walkthrough** tab when a run of the task stored a `balade.walkthrough` output. The tab renders the pull request's newest walkthrough in the page, marks one whose commit isn't the pull request head, and offers the walkthroughs of older heads. The `tab` and `section` search parameters link to a tab and a walkthrough section. **Result** lists the task's other outputs with the run that wrote each and a JSON download. `GET /api/runs/:runId/outputs/:name` returns an output's content, gzip-encoded with an immutable `ETag`, and answers `404` for a run of a project you can't read.
