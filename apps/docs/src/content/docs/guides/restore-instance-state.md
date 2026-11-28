---
title: Restore instance state
description: Restore a runtime database backup with recovery files.
---

Restore an instance from a saved backup.

## Prerequisites

Access to the instance machine, a runtime database backup, recovery metadata and credentials, and the same usine version used for the backup or a version supporting its forward migrations.

## Procedure

1. Stop the orchestrator with `usine stop` and verify it is stopped.
2. Move the current `.usine/runtime.sqlite` aside with its `-wal` and `-shm` files.
3. Copy the runtime backup to `.usine/runtime.sqlite`. Restore the instance identity, attempt connection records, known-hosts records, worker state, and credential files from the corresponding backup.
4. Start `usine up` or the instance service and inspect startup recovery before enabling new work.

## Check the result

The expected configuration revision and run history appear in the UI. Recovery reconciles retained attempts using their recorded connections. An older event record can cause work completed after the backup to run again; inspect affected items before resuming loops.
