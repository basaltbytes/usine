---
"@usine/server": minor
"@usine/orchestrator": minor
---

When the GitHub App can't read a repository, a supervisor turn and an attempt in that repository fail with the same text as the **GitHub access** entry in **Needs attention**, with its fix and link, instead of `The GitHub App installation has no access to "<repository>"`. For an App that the personal account `andril-huco` owns and a repository of the organization `Humans-Connexion`, the turn says that the App can't be installed on Humans-Connexion and to transfer it under **Advanced** in the App settings. The text names only that repository. Unless the last check ended less than a minute ago, usine checks the access again first, once for all the turns and attempts that fail meanwhile. `usine status` prints the last check under its `github` line, such as `access ok, checked 3m ago` or each problem with its link, from the new admin read `GET /api/github/access`. In `@usine/orchestrator`, `GitHubAccess` adds `explain`, and the Operator adds `githubAccess`.
