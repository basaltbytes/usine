---
"@usine/agents": minor
---

Support file-backed Antigravity host logins on headless SSH and container workers by forcing file token storage, mounting `~/.gemini/antigravity-cli/antigravity-oauth-token` into attempt containers, serializing host-login startup with `HostLoginLock`, and verifying sign-in status with `agy login --status` during preflight.
