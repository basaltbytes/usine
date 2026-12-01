---
"@usine/engine": minor
"@usine/orchestrator": patch
"@usine/server": patch
---

A paused loop now starts no attempt: a run that is queued for a worker, waiting for a retry, or approved while its loop is paused waits for the unpause, even when a worker slot frees, and an attempt that already runs finishes. A run of a paused loop leaves its capacity group when its turn comes, so runs of other loops in that group keep starting; an operator retry of a held run that waits for its provider starts its attempt at the unpause. An attempt that a restart interrupted fails before its run is held, and removing or renaming a paused loop resumes it, so its held runs start. `LoopControl.awaitUnpaused` in `@usine/engine/loop-control` waits until a loop is unpaused. The desk lists such a run's item as not moving because the loop is paused, the run page says **Held while the loop is paused**, and the loop's **Pause** and **Resume** controls say what they do to held runs.
