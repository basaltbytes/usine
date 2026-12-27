---
"@usine/server": patch
---

The desktop app keeps the unsaved YAML of a loop until you save or discard it: while the project reloads, while the form shows, and when a read fails. Closing the drawer or opening another loop asks first. A save names the revision that your edit started from, so it reports a conflict instead of replacing another member's change, and it no longer drops pending changes to the loop's form. The web app asks before another page drops the draft of a loop. Both apps say when a loop that you have unsaved changes to was deleted.
