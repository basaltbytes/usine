---
"@usine/server": patch
---

In the desktop app, you can't drag a board card that you don't have permission to move, and **Move to** in its menu is disabled with the server's reason. When the app can't check a pull request, the task page shows **Could not check the pull request** with the error and lets you check again. Without permission to merge, **Merge** is disabled with the server's reason instead of hidden.

In the desktop app and the web app, the merge confirmation closes when a new check changes the merge method. Both apps send the method that you confirmed, and the server refuses the merge when it would use another one. The task page then shows the server's reason.
