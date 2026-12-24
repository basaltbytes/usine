---
"@usine/server": patch
---

Archiving a conversation takes it out of the lists at once in the web UI and the desktop app, and puts it back with an error if the server refuses. The filters list only the conversations that match them: the open conversation no longer stays listed whatever the filter. Under **Unread**, a conversation you open stays listed until you change the filters. In the desktop app, the menu of a conversation has **Open**, **Copy link**, and **Archive**, each with an icon and a letter that selects it, and the row under the menu stays highlighted. A conversation in the sidebar shows an archive button while the pointer is on it. The filter button is always visible, its menu opens beside the list, and **Clear filters** turns every filter off. The commands `conversation.copy-link` and `conversation.clear-filters` are new.
