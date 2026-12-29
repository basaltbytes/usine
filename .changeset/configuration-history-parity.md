---
"@usine/api": minor
"@usine/orchestrator": minor
"@usine/server": patch
---

The configuration history of the desktop app shows each change as a diff of the entity's YAML or Markdown file instead of JSON, and links each changed entity to its page. **Revert** follows the server's permission: a project's maintainer can now revert a label change, and a revert that the server refuses is disabled with the reason. In the web UI and the desktop app, everyone who can read a project now gets the **History** tab of its settings. For an instance admin, the configuration view has `plugins`, the names of the plugins that the configuration has an entry for.
