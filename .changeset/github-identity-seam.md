---
"@usine/github": minor
"@usine/orchestrator": minor
---

The GitHub services now sign their requests with `GitHubIdentity` from `@usine/github/identity` instead of `GitHubApp`, which keeps its API. `appIdentityLayer` from `@usine/github/identity/app` provides the identity from `GitHubApp`. `personalIdentityLayer` from `@usine/github/identity/personal` provides one that acts as the account of a personal token, which `personalTokenLayer` reads from `USINE_GITHUB_TOKEN` or `gh auth token`. `GitHubError` adds `GitHubTokenUnavailableError` to `GitHubAppError`. In `@usine/orchestrator`, `runtimeLayer` takes a `RuntimeGitHub`, the identity and the App when there is one, as its third argument; `appRuntimeGitHub`, `gitHubAppLayer`, and `personalGitHubLayer` build it. `gitHubCredentialLayer` issues attempt tokens from the identity, and SSH and Cloudflare Workers fail with `GitHubAppRequiredError` without an App.
