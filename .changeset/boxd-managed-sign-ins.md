---
"@usine/agents": minor
"@usine/api": minor
"@usine/config": minor
"@usine/core": minor
"@usine/executor": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

boxd workers can now set `provisioner.managed_sign_ins: true` with `provisioner.isolated: false` to run Claude Code and Codex with boxd-managed sign-ins (`boxd manage integrations connect`) instead of a gateway slot or an API key. Antigravity still needs a gateway slot or an API key, because its boxd-managed sign-in contains a Google refresh token.
