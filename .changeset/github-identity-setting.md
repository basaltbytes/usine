---
"@usine/config": minor
"@usine/core": minor
"@usine/github": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

A local instance can act on GitHub as your own account instead of a GitHub App: set `github.identity: personal` in the settings document and restart. usine reads the token of your `gh` login, or `USINE_GITHUB_TOKEN`, and configuration validation refuses the setting while a worker isn't local or webhook hints are on. With a personal identity, usine enrolls the token's account as an instance admin at startup; only that account signs in, with the one-time sign-in link, and keeps its admin access. Other members keep their records and role bindings for a switch back to a GitHub App, and their browser shows why they can't sign in, with a sign-out button. The first start with the App again removes the member and binding that the personal identity added. `usine status` shows a `github` line with the account and the token's source, and `GET /api/github` returns the same facts without the token. The guide "Use your GitHub login" describes what attempts can access and how to switch back. `GitHubIdentityKind` in `@usine/core/github-identity` replaces `IdentityKind` from `@usine/github/identity`. In `@usine/config`, `UsineConfig` has `github.identity`, and `personalIdentityRefusal` explains why a configuration can't use a personal identity. In `@usine/github`, `PersonalWriter.source` names where the token comes from. In `@usine/orchestrator`, a change to `github` needs a restart while workers run, the operator API has `GET /api/github` (`GitHubIdentityView`, `gitHubIdentityView`), and the configuration editor refuses binding changes that remove the instance admin access of `KeptAdministrator`.
