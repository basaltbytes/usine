---
"@usine/server": patch
---

In the desktop app, `scrollToIndex` also scrolls a `ui.virtualList` that a plugin card's `draw` returns, and no longer scrolls the list of another card when the lists have no `key`.
