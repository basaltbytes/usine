---
"@usine/server": minor
"@usine/engine": patch
---

`usine upgrade` checks the plugins that the instance declares before it installs: it reads each plugin's peer range on `@usine/plugin` from the installed package, or from the npm registry when the package isn't installed, and compares it with the `@usine/plugin` version of the target release. During 0.x and 1.x, it refuses a release that a declared plugin doesn't accept and names the plugin. From 2.0.0, it writes an `overrides` entry in the instance's `package.json` for each plugin of the previous major that the release serves through an adapter, so that npm installs the plugin without `--legacy-peer-deps` or `--force`, and says which plugins run through the adapter. It removes an entry when the plugin accepts the release or isn't declared, and updates the entries also when `@usine/server` is already at the target release. `usine upgrade --check` lists these plugins. `@usine/engine/local-sqlite` exports `runtimeStoreReaderLayer`, a read-only `SqlClient` over an existing runtime store.
