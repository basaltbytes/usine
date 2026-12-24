---
"@usine/core": minor
"@usine/engine": patch
"@usine/orchestrator": patch
"@usine/server": patch
---

The credential holder that keys a provider capacity group comes from the provider of the attempt's model, as the executor's credential route does. Behind a gateway that holds only the OpenCode Go key, an OpenCode attempt on an OpenAI model is grouped under its worker, whose key it uses, so two such workers no longer share a capacity wait. `CredentialHolderOf` in `@usine/core/worker` takes the brain's harness and model instead of the harness.
