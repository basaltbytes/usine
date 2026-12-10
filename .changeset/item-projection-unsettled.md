---
"@usine/engine": minor
---

`ItemProjectionReader.unsettled(repository, source)` replaces `openIssues(repository)`: it returns the keys of the open items of any stream in a repository, lowest number first, so a trigger source can report the items that disappeared from its tool.
