---
"@usine/server": minor
"@usine/orchestrator": minor
---

**Needs attention** names each reason that the GitHub App can't work or can't reach a repository in the registry, under **GitHub access**, with the fix and a link to the GitHub page where you make it: for example **GitHub App can't be installed on Humans-Connexion** for an App that a personal account owns, with a repository of the organization `Humans-Connexion`. usine checks at startup, every 15 minutes, every minute while a problem remains, and soon after GitHub refuses a poll request. An instance admin can select **Check again**, which calls the new `POST /api/github/access/check`. The **Poll failed** and **Label preflight failed** entries that such a problem explains no longer appear next to it. In `@usine/orchestrator`, `NeedView` adds `GitHubAccessNeed`, the operator exports `GitHubAccessView`, `RuntimeApp` adds the App's `inspector`, `appRuntimeGitHub` takes a `RuntimeApp`, and `gitHubAppLayer` also provides `GitHubAccessInspector`.
