---
"@usine/agents": patch
"@usine/config": patch
"@usine/server": patch
---

Saving or importing a configuration refuses an agent whose model names a provider that its harness doesn't list, such as `harness: opencode` with `model: anthropic/claude-x`, and lists the providers to choose from. `admitBrain` reports it as a missing `model-provider`. A configuration that an earlier version stored with such an agent still loads, and saves are refused until the agent is fixed.
