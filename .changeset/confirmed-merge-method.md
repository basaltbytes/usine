---
"@usine/api": minor
"@usine/core": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

`mergePullRequest` takes an optional `method`, the merge method that you confirmed. When usine would merge with another method, for example because the repository's settings changed after `mergeCheck`, it refuses with `409` and `merge.method_changed`, whose data names the `expected` and the `actual` method, before it asks GitHub to merge. Without `method`, usine merges with its own choice. `@usine/core/merge` adds the `MethodChanged` refusal.
