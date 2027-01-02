---
title: Keep the orchestrator running
description: Start a detached instance and keep its machine awake.
---

Run an initialized instance in the background without keeping its terminal open.

## Prerequisites

- An initialized instance on persistent storage
- Required credentials saved in the instance `.env`
- Access as the Unix user that owns the instance

## Procedure

1. From the instance folder, start the orchestrator detached:

   ```sh
   usine up --detach
   ```

2. Check its status and logs:

   ```sh
   usine status
   tail -n 80 .usine/usine.log
   ```

3. On macOS, prevent system sleep while runs are active by running `caffeinate -s` in another terminal or disabling AC-power sleep in System Settings. Closing a laptop lid can still suspend the machine.

## Check the result

`usine status` reports the PID, version, uptime, listener, and open runs, and `.usine/usine.log` updates as work progresses. For unattended always-on operation, [host usine on a Linux server](/guides/host-usine-on-linux/) or [host usine on a Mac](/guides/host-usine-on-macos/).

## Stop and restart

Use `usine stop` to stop the orchestrator, or `usine restart` to restart it. Both hand the running attempts over to the next start within a few minutes; see [What happens to running attempts](/guides/upgrade-an-instance/#what-happens-to-running-attempts). Pass `--wait` to let every running attempt finish first. See [CLI lifecycle commands](/reference/cli/) for timeouts.

Attempts that a stop or an upgrade leaves unfinished retain their checkouts and transcripts, so the next `usine up` resumes them and their saved child sessions. Operator holds and pauses remain active across restarts, and the runaway guard stops its wall clock while a session is held or paused. Keep the harness home directory and Codex `model_provider` unchanged across restarts so saved sessions can resume; if a saved session cannot be recovered, the coordinator starts a replacement within the child-session budget.

A restart stops the background commands of an agent whose process it stops, and empties `/tmp` in an attempt container. The agent is told so in the message that continues its work, and the transcript shows **Server restarted** at that point.

If GitHub, a worker, or its provider can't be reached when an attempt reattaches, usine tries again until it answers or you [cancel the run](/guides/cancel-a-run/). The attempt keeps its worker slot, checkout, and saved session, and the run shows that it is reconnecting, with the last error. To end such an attempt after some time, set [`settings.max_reattach_minutes`](/reference/configuration/settings/#reattachment-after-a-restart). A missing checkout, or access that GitHub or the worker's provider refuses, fails the attempt at once.
