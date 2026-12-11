---
"@usine/server": minor
---

`usine up` loads the bundled plugins (`github` and `schedule`) and the plugins that the instance declares under `plugins:` through the same loader. A declared package must be listed in the instance's `package.json` and installed in its `node_modules`. Before any plugin code runs, the loader refuses a plugin whose peer range on `@usine/plugin` the server doesn't serve, and one that would load a second copy of `effect`, `@usine/plugin`, or `@usine/github`. It then imports the package, within 30 seconds, and checks that its default export has every field of a manifest and that the manifest matches its entry and its `package.json`. A plugin that is refused, or fails, including one whose load stops on an error in its code, leaves the server running and shows a need. A key under `plugins` that isn't a plugin name loads no plugin. Every plugin's webhook is served at `POST /webhooks/<plugin>`, verified with the secret that its entry maps, including GitHub's.
