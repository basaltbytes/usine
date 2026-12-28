---
"@usine/server": patch
---

Two links to one instance on one computer, such as those of two accounts or of the desktop app and `usine computer` in a terminal, no longer delete each other's source files. The default data folder is named after the instance's address and the computer's ID, and a second running link with both gets a numbered folder of its own. `usine computer --data` ends with a message when another running link uses that folder. The first start removes the folder of an earlier version and keeps the computer's ID. Conversations that ran on the computer before go on in a new session with their earlier messages. Stop any `usine computer` of an earlier version before you start this one.
