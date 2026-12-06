---
title: Pause a loop
description: Stop a loop from opening runs and starting attempts while active attempts finish.
---

Pause a loop before changing its trigger, prompt, or label rules.

## Pause behavior

A paused loop opens no new runs and starts no new attempts, including queued runs, pending retries, and runs approved while paused. Those runs remain open and start when you resume the loop. Runs waiting on a [capacity group](/guides/retry-a-run/#provider-capacity-waits) wait until resumed rather than testing the provider while paused. Active attempts finish normally; if an orchestrator restart interrupts an active attempt on a paused loop, the next attempt waits until you resume the loop.

Removing or renaming a paused loop resumes its held runs automatically.

## Prerequisites

- A running instance
- Project operator, project maintainer, or instance admin access

## Procedure

1. Open **Loops** under your project and select the loop (in the Flow view drawer or the List view).
2. Select **Pause**. Active attempts finish unless you cancel them separately.
3. Make and save your configuration changes, then select **Resume** when the loop should accept work again.

## Check the result

Confirm that the loop shows **Paused** (which persists across orchestrator restarts). Waiting runs show **Held while the loop is paused** on their run page, and **Overview** lists affected items under **Stalled**. Resuming the loop starts held runs as worker slots open and triggers a repository scan on the next poll (unchanged items remain deduplicated).
