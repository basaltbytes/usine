---
"@usine/core": minor
"@usine/agents": minor
"@usine/api": minor
"@usine/executor": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

An SSH worker whose `container.image` has a moving tag, such as `ghcr.io/basaltbytes/usine-worker:desktop`, pulls the image before each new attempt as well as at preflight, so the next attempt after a build uses the new image. A moving tag has no digit; a worker with a versioned tag or a digest pulls as before. A configuration save doesn't pull a moving tag: it checks the image on the machine. Before an attempt uses a new image, usine checks its user ID and the attempt's harness, and an image that can't run attempts holds the worker until a preflight that starts after the failure passes. When a pull changes the image, the server logs the old and the new digest, and the worker's page in the web and desktop apps shows the digest in use.
