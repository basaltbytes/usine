---
title: Pause a worker
description: Stop new attempts on a worker while its running attempts finish.
---

Pause a worker to stop new attempts from starting on it during maintenance, or to direct work to another worker. Pausing preserves the worker's configuration, slots, and preflight results.

## Prerequisites

- Instance admin access and a running instance

## Procedure

1. Open **Instance > Workers**, select the worker, and choose **Edit** (or run `usine config edit worker <name>`).
2. Enable **Paused** (or set `paused: true`) and save. The change takes effect immediately without a restart or preflight.
3. To resume scheduling on the worker, clear **Paused** (or remove `paused`) and save.

Because the scheduler assigns new attempts to the first unpaused worker in `workers` order with an open slot, pause any workers listed ahead of the one you want to target.

## Check the result

Confirm that the worker page displays **Paused**, **Overview** lists the worker as taking no new attempts, and **Needs attention** shows a reminder until you unpause it. The worker page lists the active attempts under **Attempts on this worker**; select one to open its run. They finish normally, and reattaching attempts still use their existing worker while new runs wait for an unpaused slot.
