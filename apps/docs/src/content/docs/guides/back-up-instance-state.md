---
title: Back up instance state
description: Copy the runtime database and the files needed for instance recovery.
---

Create a recoverable copy of configuration, run history, and attempt recovery metadata.

## Prerequisites

- Access to the instance folder
- An existing backup directory on persistent storage and a new destination filename

You can run `usine backup` while the orchestrator is active.

## Procedure

1. From the instance folder, create a runtime database backup:

   ```sh
   usine backup /backups/instance.sqlite
   ```

2. Confirm that the command writes `instance.sqlite`. (If upgrading from an older installation with `.usine/durable.sqlite`, see [Upgrade from a version with a Pi parent session](/guides/upgrade-an-instance/#upgrade-from-a-version-with-a-pi-parent-session).)
3. Copy `.env`, `.usine/github-app.json`, `.usine/instance-id`, `.usine/attempt-connections/`, `.usine/known-hosts/`, and `.usine/ssh-workers/` to protected backup storage. Include referenced SSH keys and provider credentials through your credential backup process.
4. To preserve active local checkouts as well, stop the orchestrator before copying `.usine/workers/`.

## Check the result

Confirm that the backup file exists with owner-only permissions. The runtime database contains configuration revisions, events, runs, transcripts, and coordinator journals, omitting unused database pages.

`usine config export` is useful for reviewing configuration as files, but excludes history and pause state. Protect backups with the same access controls as source code, because transcripts can contain repository contents and tool output. See [Restore instance state](/guides/restore-instance-state/) for recovery steps.
