---
title: Restore instance state
description: Restore a runtime database backup with recovery files.
---

Restore an instance from a saved backup.

## Prerequisites

- Shell access to the instance machine
- A runtime database backup, recovery metadata, and credential files
- The same usine version that created the backup, or a newer version supporting forward migrations

## Procedure

1. Stop the orchestrator with `usine stop` and confirm it is stopped (`usine status`).
2. Move the current `.usine/runtime.sqlite`, `.usine/runtime.sqlite-wal`, and `.usine/runtime.sqlite-shm` files aside.
3. Copy the backup to `.usine/runtime.sqlite`, and restore `.usine/instance-id`, `.usine/attempt-connections/`, `.usine/known-hosts/`, worker state, and credential files from the same backup set.
4. Start `usine up` (or the instance service) and check startup recovery before enabling new work.

## Check the result

Confirm that the expected configuration revision and run history appear in the web UI. Because an older database snapshot can cause work finished after the backup to match triggers again, review affected items before resuming loops.
