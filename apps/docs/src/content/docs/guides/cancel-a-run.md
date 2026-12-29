---
title: Cancel a run
description: Stop open work and preserve its changes for recovery.
---

Cancel an open run and stop its active attempt.

## Prerequisites

- An open run
- Project operator access or a higher role

## Procedure

1. Open the run drawer or run page and inspect the active attempt.
2. Open the **More actions** menu (`⋯`) beside the run's title and select **Cancel run**. The entry changes to **Confirm cancel**: select it again to cancel the run. To keep the run, close the menu or move the pointer out of it.

   When you choose **Cancel run** from the command palette, the menu opens at **Confirm cancel**. Press **Escape** to close the menu and keep the run drawer open.
3. If the attempt cannot be confirmed stopped (for example, due to a lost worker connection), restore access to the worker and monitor **Needs attention**; reconciliation retries the stop every three minutes.

## Check the result

Confirm that the run closes as **Canceled** after its attempt stops. Write-access attempts push recoverable changes to a salvage branch before cleanup; if a stop remains unconfirmed, the checkout and worker slot stay reserved until reconciliation succeeds.

Unchanged GitHub item state does not start a replacement run. Use [Run completed work again](/guides/run-again/) to repeat succeeded or canceled work, or **Retry** for failed runs.
