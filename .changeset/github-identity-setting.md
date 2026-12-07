---
"@usine/config": minor
"@usine/github": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

A local instance can act on GitHub as your own account instead of a GitHub App: set `github.identity: personal` in the settings document and restart. usine reads the token of your `gh` login, or `USINE_GITHUB_TOKEN`, and configuration validation refuses the setting while a worker isn't local or webhook hints are on. With a personal identity, usine enrolls the token's account as an instance admin at startup; only that account signs in, with the one-time sign-in link, while other members keep their records and role bindings for a switch back to a GitHub App. `usine status` shows a `github` line with the account and the token's source, and `GET /api/github` returns the same facts without the token. The guide "Use your GitHub login" describes what attempts can access and how to switch back. In `@usine/config`, `UsineConfig` has `github.identity` (`GitHubIdentityKind`), and `personalIdentityRefusal` explains why a configuration can't use a personal identity. In `@usine/github`, `PersonalWriter.source` names where the token comes from. In `@usine/orchestrator`, a change to `github` needs a restart while workers run, and the operator API has `GET /api/github` (`GitHubIdentityView`, `gitHubIdentityView`).
