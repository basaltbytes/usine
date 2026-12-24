---
"@usine/server": patch
---

Archive requests for conversations reach the server one at a time, in the order you made them, in the web UI and the desktop app. If you archive a conversation and unarchive it before the server answers, it ends in your list. In the web UI, a list refresh during a request no longer brings an archived row back for a moment.

The menu of a conversation in the web UI now matches the desktop app: **Open**, **Copy link**, and **Archive**, each with an icon and a letter that selects it, and the row under the menu stays highlighted. A row shows an archive button beside its three dots while you point to it. The filter menu shows a mark before each entry, opens beside the titles of the list, and has **Clear filters**. In the desktop app, a conversation in the supervisor inbox shows the same archive button as a conversation in the sidebar, and the inbox filter menu leaves the titles in view.
