---
"@usine/core": minor
"@usine/gateway": minor
"@usine/cloudflare": patch
---

The worker's `cookie` header no longer reaches a model provider's upstream through the Node gateway, for a provider without a `passThrough` list too: `ModelProvider.passes` refuses it for every provider. `upstreamSearch` removes the `key`, `$key`, and `access_token` query parameters in any case, the parameters where the catalog's Google protocol reads a credential, so a caller token in `KEY=`, `$key=`, or `access_token=` no longer reaches the upstream through the gateway or a Cloudflare sandbox. `@usine/core/agent/provider` exports `CredentialUpstream`, an `https://` base URL, or `http://` to a loopback host, and `ProviderProtocol.upstream` takes it, so a catalog entry can't send its key in cleartext. `@usine/gateway` re-exports it as the schema of a provider's upstream, a ChatGPT login's token endpoint, the upstream overrides, and a connected credential's stored upstream, so a catalog and settings that an application builds for `gatewayLayer` go through the same check as the environment variables.
