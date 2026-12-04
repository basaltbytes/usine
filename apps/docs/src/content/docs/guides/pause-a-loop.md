---
title: Pause a loop
description: Stop a loop from opening runs and starting attempts while running attempts finish.
---

Pause a loop before changing how it selects work.

## What a pause does

A paused loop opens no new runs from its trigger and starts no attempts. This includes runs that are queued for a worker, waiting for a retry, or approved while the loop is paused, even when a worker slot is free. These runs keep their place as open runs and start when you resume the loop. A run of a paused loop that waits for a [capacity group](/guides/retry-a-run/#a-run-that-waits-for-its-provider) at capacity stays in that wait until its turn comes, then leaves the group and is held, so it doesn't test the provider and runs of other loops in that group start once the provider answers. When you retry such a run, its attempt starts when you resume the loop, without waiting for the provider's next try. Attempts that are already running finish. If an orchestrator restart ended an attempt of a paused loop without its result, the attempt fails as interrupted and the run is held; the next attempt starts after a restart when you resume the loop.

When you remove or rename a paused loop, usine resumes it, so the runs that the pause held start. A removed loop has no **Resume** control.

## Prerequisites

A running instance and project operator, project maintainer, or instance admin access.

## Procedure

1. Open **Loops**, under the project, and select the loop.
2. Select **Pause**. Running attempts finish; cancel them separately if required.
3. Make and review the configuration change. Select **Resume** when the loop can open runs and start attempts again.

## Check the result

The loop displays its paused state until resumed, including after an orchestrator restart. A run that the pause holds shows **Held while the loop is paused** on its run page, and the desk lists its item as not moving because the loop is paused. Resuming the loop starts the held runs as worker slots free up. Resuming an issue or pull request loop causes the next poll to scan repository items again. Unchanged item content remains deduplicated.
