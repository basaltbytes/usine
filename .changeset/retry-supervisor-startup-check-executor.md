---
"@usine/executor": minor
---

The supervisor sandbox runs its startup check in the background and retries it. When the container runtime doesn't answer, containers of an earlier process remain, the image can't be prepared, or the test container fails or can't be removed, usine checks again every minute, or as soon as a turn arrives. Before, a runtime that didn't answer, remaining containers of an earlier process, or a failed test container refused every turn until a restart. The check also keeps track of a container runtime whose containers it couldn't remove, and refuses turns until their removal is verified, even when it finds another runtime.
