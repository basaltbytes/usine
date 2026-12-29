---
"@usine/server": patch
---

When a remote instance restarts, the desktop app shows **Reconnecting to remote instance** and keeps trying for five minutes instead of stopping at the first HTTP 502. In the web UI, a page that couldn't load during the restart loads again when the connection is back.
