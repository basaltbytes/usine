---
"@usine/config": patch
---

usine rejects a configuration change if a schedule loop sets `repository` and matches more than one repository in its project. This prevents a single tick from starting multiple runs in the same work repository.
