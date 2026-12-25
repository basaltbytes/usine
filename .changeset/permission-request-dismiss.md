---
"@usine/api": patch
"@usine/server": patch
---

A supervisor permission request in **Needs attention** has no **Dismiss** in the desktop app, because only an answer removes it. The web and desktop apps show **Dismiss** only on the entries whose `can.dismissNeed` allows it. On a permission request, `can.dismissNeed` and `can.undoDismissNeed` give the reason `Answer the request to remove it.`
