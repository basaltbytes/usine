---
"@usine/server": patch
---

In the desktop app, several commands can share a default keyboard shortcut. The shortcut runs the first command that applies where you are, and goes on to the focused element when none applies. A shortcut that you set in the `keymap` object of `config.json` still runs only the command that you name. The account menu, the filter menu of the conversation lists, and the menus of conversations, loops, runs, and tasks show the shortcuts of their commands, as does the tooltip of each control that runs one.
