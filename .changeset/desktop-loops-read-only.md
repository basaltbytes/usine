---
"@usine/server": patch
---

In the desktop app, the **Loops** page is read-only for members who can't change the project's loops, as in the web app. The loop drawer shows each field as text, and **New loop**, **Save**, and the label forms don't appear. Before, the server refused the change when you saved it. YAML that you didn't edit in the drawer follows each new revision, so it no longer counts as an unsaved change. After you save YAML there, the next save waits for the server's answer, and an edit that you undo in the meantime stays in the drawer.
