---
"@usine/github": minor
---

`@usine/github/diagnosis` exports `GitHubAccessInspector`, which checks the GitHub App's credentials, its installations, and each registry repository, and returns an `AccessReport` with a typed `AccessProblem` for each reason that the App can't reach a repository, for example an App that a personal account owns for a repository in an organization. `accessProblemCopy` and `accessProblemText` give each problem's title, cause, and fix. `@usine/github/account` exports `GitHubAccount` and `readAccount`, which reads whether a login is a user or an organization on GitHub, or doesn't exist.
