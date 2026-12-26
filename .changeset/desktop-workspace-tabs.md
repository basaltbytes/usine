---
"@usine/server": patch
---

The desktop app can open pages in tabs. Tabs are an experimental feature and off by default: turn on **Tabs** under **Experimental** in **Settings…**, or set `"experimental": { "tabs": true }` in `config.json`. With tabs on, Command+click, or Ctrl+click on Windows and Linux, and a middle click open a page in a new tab, and `mod+t` opens the palette to choose one. A tab keeps its scroll position, filters, and unsaved edits while you work in another, and the tabs of each saved connection come back after a restart. `mod+1` to `mod+9` select a tab, and the new `tab.*` commands can have keys in `keymap`. With tabs off, the window shows one page, and asks before another page replaces one with unsaved changes. The page that was open comes back after a restart. **Overview** opens with `mod+shift+o`.

The forms that create an entity, such as **New project**, ask before another page discards the name. A task or run with a message, a prompt, or a comment that you haven't sent keeps that text until you restart the app.
