---
"@usine/server": patch
---

`usine up` refuses an instance folder on a Windows drive mounted by WSL, such as `/mnt/c`, and says to create it in the Linux home directory. On such a drive, file modes don't hold and SQLite's write-ahead log isn't safe.
