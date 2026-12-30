---
"@usine/agents": minor
"@usine/server": minor
---

Antigravity can use its boxd-managed sign-in on workers with `provisioner.managed_sign_ins: true` instead of a gateway slot or an API key. This sign-in gives the attempt's code a Google refresh token, so use it only for repositories and loops that you trust.
