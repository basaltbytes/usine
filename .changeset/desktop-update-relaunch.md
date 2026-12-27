---
"@usine/server": patch
---

**Restart to update** starts the new version of the desktop app more reliably. On macOS and Linux, the app checks that the new version runs after the update, and tries up to five times to start it. If it still doesn't start on macOS, a notification asks you to open it from **Applications**. The steps and errors of each update are in `updates/apply.log` in the app's cache folder.
