---
"@usine/server": patch
---

Setup works behind an HTTP proxy. The requests that `usine up` sends to GitHub during setup now use `HTTPS_PROXY`, `HTTP_PROXY`, and `NO_PROXY`, as the requests of a running instance do.
