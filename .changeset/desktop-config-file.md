---
"@usine/server": patch
---

The desktop app no longer overwrites a `config.json` that it couldn't read. While the file is invalid, an alert shows the error with a **Reload** button, and adding, renaming, or removing a connection or switching the update channel fails with a message. After a failed write, the alert stays until a write works. A wrong value costs only itself, and the message about it names its place without showing the value. An edit made during a save is kept, a file that stays empty is written again, keys that the app doesn't know stay in the file, and a linked file stays a link with its permissions. Removing a connection removes its entry or fails with a message, and a connection whose `id` you change keeps its sign-in and its open page.
