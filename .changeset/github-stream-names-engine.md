---
"@usine/engine": patch
---

A migration renames the sources of the stored GitHub item projections from `issue` and `pr` to `github.issue` and `github.pr`, the names of their streams, and the open-issue check reads `github.issue`.
