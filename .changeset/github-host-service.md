---
"@usine/github": minor
---

New `@usine/github/plugin` subpath: `PluginGitHub`, the GitHub client that the server lends to a plugin that lists `github` in `uses`, and `GitHubFacts`, the facts that the plugin's settings check reads. The client sends requests as the instance's identity and never returns its token. Each method that names a repository fails with `RepositoryNotRegisteredError`, without a request, for a repository outside the registry. `app.deliveries` returns the App's deliveries that name a registered repository as `RepositoryDelivery` values, with the newest ID of the read. New `@usine/github/rest` subpath: `GitHubRest` sends a REST request as the instance's identity.
