---
"@usine/server": patch
---

In the desktop app, a right click on a row opens a menu. The rows are those of the sidebar, **Tasks**, the **Board**, **Overview**, the history of a task, and the page of a worker. Links and chips to a page have a menu too. It opens the page, copies its link, and has the actions of the task or run, such as **Approve**, **Move to**, and **Cancel run…**. The **⋯** buttons of cards and runs open the same menu, which lists only what you can do now. The new `link.copy:<command>` command copies the address of a page, and can have a key in `keymap`.
