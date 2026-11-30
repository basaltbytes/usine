---
"@usine/agents": patch
---

The Codex app-server decoders are generated from the Codex 0.172.0 schema, the release that worker images install, so `CODEX_PROTOCOL.version` and `CODEX_CLI_VERSION` are both 0.172.0. The protocol conformance check compiles against the types that the Codex 0.172.0 binary generates, checked in under `protocol-conformance/codex/` and refreshed with `pnpm --filter @usine/agents codex:types`, and no longer depends on `@pwrdrvr/codex-app-server-protocol`. The schema generator now reads integer enums as open numbers and keeps the variants of a union variant inline, so their titles can repeat. Preflight still accepts 0.172.0 and 0.164.0.
