---
"@usine/server": patch
---

A script can no longer end the desktop app with a command that has `tab.open` inside itself thousands of times. The app refuses a `tab.open` or `tab.open-behind` inside another one, and a command ID of more than 512 bytes. The script's log in **Desktop plugins** says why.
