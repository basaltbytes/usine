---
"@usine/api": minor
"@usine/config": minor
"@usine/core": minor
"@usine/durable": minor
"@usine/engine": minor
"@usine/executor": minor
"@usine/github": minor
"@usine/orchestrator": minor
"@usine/plugin": minor
"@usine/plugin-github": minor
"@usine/plugin-schedule": minor
"@usine/server": minor
---

Loops can select a work repository by name or expression. Sources own their item keys and describe the items shown on run pages. The SQLite upgrade preserves existing item history, pending resets, and step outputs. `CodeHost` supplies repository URLs and attempt credentials. Agents report issues they open with `[usine:issue <number>]`. usine verifies the issues and links them to the originating run and item. If verification fails, the attempt stops without an automatic retry to avoid opening duplicates.
