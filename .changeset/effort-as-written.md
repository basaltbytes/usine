---
"@usine/core": minor
"@usine/agents": minor
"@usine/config": minor
"@usine/api": minor
"@usine/durable": minor
"@usine/server": minor
---

usine sends the effort of an agent, a decision brain, or the supervisor to its harness as written. An effort is any text of 1 to 64 characters, so a level that a new harness version adds works without a usine upgrade, and an agent's effort that the harness refuses fails the attempt with the harness's own message, without a retry. If the harness refuses the effort of a decision brain, the attempt completes with the child's report, as for any other failed decision. `off` still turns thinking off for Claude Code. The web and desktop forms accept any effort and suggest the usual ones. Earlier versions translated some efforts, so the first start replaces the stored ones with the value that the harness received, in one configuration revision: `minimal` becomes `low` for Claude Code, and `off` becomes `none` for Codex and OpenCode, in agents, decision brains, and `settings.supervisor`. An import of a configuration folder makes the same replacements. In the packages, `Effort` is a branded string schema, a request that Codex or OpenCode refuses fails with the new `HarnessRefusedError`, `EFFORTS` and `UnsupportedEffortError` are removed, and `efforts` in `GET /api/configuration/capabilities` is a list of suggestions typed as strings.
