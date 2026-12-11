---
"@usine/orchestrator": minor
"@usine/server": patch
---

The server lends the instance's GitHub identity to plugins as the `github` host service, limited to the registered repositories. The instance keeps one GitHub backoff: a rate limit that a plugin, a merge, a Board move or the CI reconcile meets delays every later GitHub request. A request that GitHub refuses with 401, 403 or 404 asks for a GitHub access check, and Needs attention shows the GitHub token entry from the last request sent with a personal identity's token. `pluginRegistryLayer` builds the bundled plugins' registry with the host services that the runtime lends.
