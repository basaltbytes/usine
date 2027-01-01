---
"@usine/core": minor
"@usine/agents": minor
"@usine/config": minor
"@usine/api": minor
"@usine/durable": minor
"@usine/engine": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

**Breaking**: agent files, their `decision` settings, and `settings.supervisor` have `options` in place of `effort`: write `options: { effort: high }` where you had `effort: high`. The first start moves the stored efforts, and `usine config import` refuses a folder that still has `effort`, so export the folder again or edit its files.
