---
"@usine/server": patch
---

`usine computer` replaces your home folder by `~` in the tool calls, tool results, and answers of a turn before it sends them. Before, a path such as `/Users/ada.lovelace/notes.md` showed your account name to everyone who can read the conversation. The path of another folder, such as `/Users/ada.lovelace2` or `/Users/ada.lovelace-old`, stays. A folder next to your home folder with the same name plus a space or other punctuation shows `~` too: `/Users/ada.lovelace Archive` becomes `~ Archive`. Update usine on your computer to get the change; earlier turns keep the paths that they have.
