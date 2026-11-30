---
"@usine/agents": minor
---

Worker preflight accepts only Codex CLI 0.172.0, which worker images install, and 0.164.0, the release that recorded the Codex replay fixtures. It refuses 0.159.0 through 0.159.3 with a version error before any account request, and `supportedCodexVersions` no longer lists them. Rebuild workers that still run a 0.159.x image.
