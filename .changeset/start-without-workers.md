---
"@usine/api": patch
"@usine/engine": minor
"@usine/executor": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

`usine up` starts whether or not its workers answer. Before, the server exited when every worker failed its startup check, and one worker that hung kept the attempts of all workers waiting for up to 10 minutes. Each startup check now runs in the background for at most 60 seconds, and the attempts on a worker resume as soon as that worker's check passes. A worker whose check fails or runs out of time is unavailable, with the reason, and usine checks it again after 1, 2, 5, and 10 minutes. `usine up` prints `Worker <name> is unavailable:` with the reason for each one. The attempts of a worker that ran out of time keep their slots, checkouts, and machines until the worker answers. `GET /api/ready` returns HTTP 200 once the routes are installed, without waiting for worker checks or attempt recovery. The check of a provisioned worker tries up to three times when its provider doesn't answer. In `@usine/engine/step-executor`, `WorkerStartupChecks` is the service through which a host tells the engine when a worker's startup check ended; without it, the engine treats every worker as checked. `WorkerStatus` in `@usine/orchestrator` has the new field `startupFailures`. The new entry point `@usine/executor/check-limit` exports `withinCheckLimit` and `isUnansweredCheck`.
