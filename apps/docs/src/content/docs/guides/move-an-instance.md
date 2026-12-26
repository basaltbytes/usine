---
title: Move an instance to another machine
description: Transfer stored state, credentials, and recovery metadata without duplicate execution.
---

Transfer an instance to a new host while preserving configuration, run history, and recoverable attempts.

## Prerequisites

- Access to both source and destination machines
- The same usine version on the destination, or a newer version supporting forward migration
- Prepared remote-worker connectivity and a destination folder on persistent storage

## Procedure

1. Run `usine status` on the source to note the installed version, install that version on the destination, and stop the source orchestrator:

   ```sh
   usine stop --wait
   ```

   Keep the source stopped so only one orchestrator runs the instance. `--wait` lets the running attempts finish. Leave it out only if the destination must resume them.

2. Copy the instance folder as the destination owner, excluding dependencies, logs, backups, and runtime lock files:

   ```sh
   rsync -a --chmod=go-rwx --exclude node_modules/ --exclude .usine/usine.log \
     --exclude .usine/backups/ --exclude .usine/instance.lock \
     --exclude .usine/instance.pid --exclude .usine/instance.json \
     ./ usine-orchestrator:factory/
   ```

   Keep `.usine/runtime.sqlite`, `.env`, `.usine/github-app.json`, `.usine/instance-id`, worker state, SSH recovery records, known-hosts files, and `.usine/attempt-connections/`.

3. Copy referenced SSH keys and trusted host entries, and set up harness logins for the destination service user with owner-only permissions. Avoid sharing an OAuth refresh token between two active machines; create a fresh login on the destination if needed.
4. Update `.env` for the destination `USINE_ORIGIN` and any worker credential variables, and update fixed-worker firewall rules for the new orchestrator IP address.
5. Start `usine up` (or the configured service) on the destination and inspect startup recovery logs.

## Check the result

Confirm that `usine status` reports the running destination process, the web UI shows your configuration and history, and the source remains stopped. Retained remote attempts reattach or retry from salvage; local-worker attempts reattach only when the destination folder uses the exact same absolute path as the source, and otherwise retry on a new attempt.
