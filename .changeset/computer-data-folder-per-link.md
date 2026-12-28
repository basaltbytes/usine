---
"@usine/server": patch
---

Two links to one instance on one computer, such as those of two accounts or of the desktop app and `usine computer` in a terminal, no longer delete each other's source files. The default data folder is named after the instance's address and the computer's ID, and a second running link with both gets a numbered folder of its own. `usine computer --data` ends with a message when another running link uses that folder. A computer that connected before without `--id` or `--data` appears as a new one on the instance. Its earlier folder stays at `~/.usine/computer/<hash>`, where `<hash>` is the SHA-256 of the instance's address, and you can delete it. With the same `--id`, the computer stays the same one, and its conversations go on in a new session with their earlier messages. With an unchanged `--data`, nothing changes.
