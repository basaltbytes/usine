---
"@usine/server": patch
---

The desktop app no longer overwrites a `config.json` that it couldn't read. While the file is invalid, an alert shows the error with a **Reload** button, and adding, renaming, or removing a connection or switching the update channel fails with a message. A wrong value costs only its own key, an empty file is written again, keys that the app doesn't know stay in the file, and a linked file stays a link with its permissions.
