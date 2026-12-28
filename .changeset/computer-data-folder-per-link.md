---
"@usine/server": patch
---

Two links to one instance on one computer, such as those of two accounts or of the desktop app and `usine computer` in a terminal, no longer delete each other's source files. The default data folder is named after the instance's address and the computer's ID, and a second running link with both gets a numbered folder of its own. `usine computer --data` ends with a message when another running link uses that folder. The first start with a default folder removes the conversations, sources, and Codex home of usine from the default folder of an earlier version, once, and keeps the computer's ID and your own files. Conversations that ran in that folder go on in a new session with their earlier messages; with an unchanged `--data`, they keep their session. Stop any `usine computer` of an earlier version before you start this one.
