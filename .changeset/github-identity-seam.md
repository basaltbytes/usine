---
"@usine/github": minor
"@usine/orchestrator": minor
---

The GitHub services now sign their requests with `GitHubIdentity` from `@usine/github/identity` instead of `GitHubApp`, which keeps its API. `appIdentityLayer` from `@usine/github/identity/app` provides the identity from `GitHubApp`. `personalIdentityLayer` from `@usine/github/identity/personal` provides one that acts as the account of a personal token, which `personalTokenLayer` reads from `USINE_GITHUB_TOKEN` or `gh auth token`. `GitHubError` adds `GitHubTokenUnavailableError` to `GitHubAppError`. In `@usine/orchestrator`, `runtimeLayer` takes the identity layer as its third argument, `appGitHubLayer` builds it from the App's credentials, and `gitHubCredentialLayer` issues attempt tokens from the identity.
