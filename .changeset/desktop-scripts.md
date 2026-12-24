---
"@usine/server": minor
---

Customize the desktop app in JavaScript. `init.js` in the app's configuration folder adds commands, keyboard shortcuts, and status bar entries, and saving the file applies it. A plugin is a folder in `plugins/` with a `plugin.json` that does the same and that you can share. **Desktop plugins…** in the account menu lists the scripts with their errors and logs, and turns each one off or on. In the command palette, **Reveal init.js in Finder** creates an example to start from. `usine-rune --no-plugins` starts without scripts, and `--plugin-dir <folder>` adds one plugin for that launch.
