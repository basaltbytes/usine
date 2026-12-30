---
title: Run completed work again
description: Open a new run for a succeeded or canceled run's saved item state.
---

Repeat a loop on the same saved item state without changing GitHub labels.

## Prerequisites

- A succeeded or canceled run
- Project operator access or a higher role
- No open run of this loop on the item. For an exclusive loop, wait for every other run on the item to close. A shared loop can run alongside other shared loops.

## Procedure

1. Open the run drawer, the run page, or the run's action menu under **History** on the task page.
2. Select **Run again** to reuse the prompt and agent, or select **Edit and run again** to change them before selecting **Save and run again**. If the agent and the loop are limited to different workers, no run opens and the message names both lists (see [Worker targeting](/reference/configuration/loops/#worker-targeting)).
3. Inspect the new run and approve it if the loop currently requires approval.

## Check the result

Confirm that a new run opens linked to the original run, recording your login and timestamp while leaving the original run unchanged. If you opened another page or another run before the server answered, that stays on screen. Find the new run under **History** on the task page. The new run follows the loop's current approval condition and cycle budget; if the loop is paused, the run stays held until you resume the loop.
