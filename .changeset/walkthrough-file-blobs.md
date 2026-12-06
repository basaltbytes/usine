---
"@usine/core": minor
"@usine/github": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

The **Walkthrough** tab loads a changed file when the reader opens its row, so a walkthrough built with `balade build --file-content none` can hold each file's hunks and blob SHAs instead of its content, and still offers context expansion. The operator API adds `projectBlob` at `GET /api/projects/:project/:repository/blobs/:sha`, which returns a blob's text to a member who can read the project. usine caches blobs under `.usine/blobs` in the instance directory, up to 256 MB, and answers 413 for a blob over 8 MiB, 415 for one that isn't UTF-8, and 503 with `Retry-After` when GitHub limits the request rate. `@usine/core` adds `BlobSha` to `@usine/core/repository`, `@usine/github` adds `GitHubBlobs` at `@usine/github/blobs`, and `@usine/orchestrator` adds the endpoint and its error statuses.
