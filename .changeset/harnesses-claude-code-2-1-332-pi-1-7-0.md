---
"@usine/agents": patch
"@usine/executor": patch
---

Pi children run on the Pi packages 1.7.0, and Claude Code children on the Claude Agent SDK 0.3.332. Worker images install Claude Code 2.1.332, the version that the SDK expects: the attempt image is `ghcr.io/basaltbytes/usine-worker:claude-2.1.332-codex-0.172.0-opencode-2.3.2-05f91f426636`, and the Cloudflare sandbox image and Hetzner workers install the same version. In Pi, a ChatGPT subscription login is now the **OpenAI Codex** entry under **Sign in with an account**.
