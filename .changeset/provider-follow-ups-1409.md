---
"@usine/core": patch
"@usine/executor": patch
"@usine/gateway": patch
---

A model provider that reads one gateway variable for two purposes, such as an upstream variable that is also its API key variable, is refused, so the gateway never reads a key as an upstream URL. A gateway's provider report with a credential kind that the orchestrator doesn't know no longer fails the read: the slot keeps its routes, and preflight refuses only a worker whose `llm_providers` lists that slot. When the gateway ignores a saved ChatGPT login because its slot's provider no longer accepts it, the next save of the provider credentials deletes the login's `codex-<id>.json` file with its record.
