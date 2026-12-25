---
"@usine/server": patch
---

In the desktop app, unsaved edits in the **YAML** tab of a loop stay when the loop refreshes, when a read of it fails, and while the form shows. If another member saved the loop in the meantime, saving the YAML reports a conflict. Before, it replaced their change.
