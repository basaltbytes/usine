---
"@usine/expression": patch
"@usine/engine": patch
"@usine/config": patch
"@usine/github": patch
---

Schemas that a plugin names are now declared in `@usine/core` and re-exported from their former subpaths, so imports don't change: `Source` and `Environment` with its parts from `@usine/expression/expression-engine`, the submission results and `RevokeScope` from `@usine/engine/engine`, `CursorKey` from `@usine/engine/cursor`, `DeclaredLabel` and `GitHubLabelColor` from `@usine/config/label`, and `RepositoryLabel`, `RepositoryLabelName`, and `RepositoryLabelColor` from `@usine/github/polling`. `@usine/expression` now depends on `@usine/core`.
