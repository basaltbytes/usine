---
"@usine/core": minor
"@usine/config": minor
"@usine/plugin": minor
"@usine/github": minor
"@usine/plugin-github": minor
"@usine/agents": minor
"@usine/executor": minor
"@usine/durable": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

Agents on Claude Code and Codex now load the repository's own configuration by default: instruction files, skills, and settings, and on Claude Code also hooks and MCP servers. Pull requests from forks are excluded. Set `settings.repository_trust` to `none` to get the earlier behavior, or to `all` to include forks. `if` conditions and prompts on `github.pr` can read `item.isCrossRepository`, and the `pullRequest` handler of a source plugin must return `origin`.
