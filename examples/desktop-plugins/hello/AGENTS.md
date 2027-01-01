# A plugin of the usine desktop app

The name of this folder is the ID of the plugin.

1. Read `usine.d.ts` and `plugin.json` first. `usine.d.ts` has everything that a script can import. `plugin.json` declares the commands and the entries of the plugin, and `init.js` has one function for each of them.
2. Change `init.js` or `plugin.json`, and save. The app applies a save at once, without a restart.
3. Look for an error. It shows in the card, in the status bar, and in **Desktop plugins**, where the log is. To open **Desktop plugins**, select the account at the bottom of the sidebar. `console.log` writes to that log.

Don't change `usine.d.ts` and `usine.schema.json`. They describe the version of the app that created this folder.

The app runs the scripts in an engine of its own, which isn't a browser or Node.js. Scripts can't read files or make requests.

- Guide: https://docs.usine.dev/guides/write-a-desktop-plugin/
- Fields of `plugin.json`: https://docs.usine.dev/reference/desktop-plugins/manifest/
- Functions of `@usine/desktop`: https://docs.usine.dev/reference/desktop-plugins/functions/
- Nodes of `@usine/desktop/ui`: https://docs.usine.dev/reference/desktop-plugins/ui/
