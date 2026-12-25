---
"@usine/api": minor
"@usine/orchestrator": patch
---

`@usine/api/computer/sentences` holds what the web and desktop apps say about where a conversation runs, such as "Waiting for MacBook Pro to connect.", in `sentences.json`. `sentence(key, values)` returns one of them. `@usine/api/computer/agents` decides whether an agent can run and what the apps say about it: `GET /api/computers` now has `available` and `line` for each computer and each of its agents. `@usine/api/computer/efforts` has the names of the effort levels. A turn that waits says in `full` whether its computer runs as many turns as it can. The view of a turn on a computer no longer has the folders of its member (`cwd` and `home`).
