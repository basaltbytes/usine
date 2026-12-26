---
"@usine/executor": patch
"@usine/server": patch
---

When usine can't remove the containers that an earlier process left on an SSH worker, such as when the worker or its container runtime doesn't answer right after a restart, it tries again at the next use of the worker. Attempts reattach and new attempts start once the removal succeeds. Before, usine kept the first failure until its process exited, so runs on that worker kept showing that they were reconnecting, and new attempts failed with the same error.
