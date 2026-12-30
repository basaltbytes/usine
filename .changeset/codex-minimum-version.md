---
"@usine/agents": patch
"@usine/server": patch
---

A local worker, and an SSH worker without a container runtime, accept Codex CLI 0.164.0 or any later release, so the current release from npm, 0.180.0, passes the version check. The attempt image and the Cloudflare sandbox image still require an exact release.
