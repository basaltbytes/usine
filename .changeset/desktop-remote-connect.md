---
"@usine/server": patch
---

The desktop app reuses connections and requests compressed responses from remote instances. It uses HTTP/2 when available. When you reconnect with a saved sign-in, the app checks compatibility and your session in parallel, then loads the overview and other instance data together.
