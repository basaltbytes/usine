---
"@usine/agents": patch
"@usine/executor": patch
---

Pi children run on the Pi packages 1.8.0, and Claude Code children on the Claude Agent SDK 0.3.335. Worker images install Claude Code 2.1.335, the version that the SDK expects: the attempt image is `ghcr.io/basaltbytes/usine-worker:claude-2.1.335-codex-0.172.0-opencode-2.3.2-9c4d53431297`, and the Cloudflare sandbox image and Hetzner workers install the same version.
