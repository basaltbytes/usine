---
"@usine/agents": patch
"@usine/executor": patch
---

With a ChatGPT login through the gateway, a worker's Codex reads its model list from the gateway, which returns the login's catalog, so a model newer than the catalog bundled in the CLI, such as `gpt-6.3-astra` on Codex 0.177.1, launches. With an API key, the host login, or the Cloudflare sandbox, Codex still lists its bundled catalog. When Codex lists no models at all, for example after a failed catalog request, the launch skips the model and effort checks and logs a warning that names the model and the CLI version, instead of failing with an unknown model. A harness credential can declare a `gatewaySubscription` wiring for a gateway that holds a subscription credential.
