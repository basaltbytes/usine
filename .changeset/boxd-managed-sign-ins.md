---
"@usine/api": minor
"@usine/config": minor
"@usine/executor": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

boxd workers can now set `provisioner.managed_sign_ins: true` with `provisioner.isolated: false` to run harnesses on `host-login` with boxd-managed sign-ins (`boxd manage integrations connect`) instead of requiring a gateway slot or static API key.
