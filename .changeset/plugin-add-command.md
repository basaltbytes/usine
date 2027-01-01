---
"@usine/server": minor
---

`usine plugin add <source>` installs a plugin from npm or GitHub, with a global server and in a folder from `create-usine`. It checks that the plugin loads, opens its settings in your editor, and names the variables to set. `usine plugin list` shows the installed plugins, and `usine plugin remove <name>` removes one. Restart usine to apply a change.

A plugin in the instance's `package.json` keeps working. To manage it with these commands, run `usine plugin add <package>@<version>`. `usine upgrade` no longer changes the versions of plugins.
