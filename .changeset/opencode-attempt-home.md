---
"@usine/executor": patch
---

On an SSH worker, usine now creates the attempt home of each harness that needs one, with mode `0700`, before the attempt's container starts, whether or not it writes a file there. Before, the OpenCode home was never created, so the container started without it and OpenCode sessions failed with `PermissionDenied`. An attempt container whose writable directory is missing on the machine now fails the attempt with an error that names the directory, instead of starting without it. The warning about skipped machine paths now also names each missing login file.
