---
title: Remove a worker
description: Stop admitting attempts and retire a worker safely.
---

Remove a worker from instance configuration before deleting its underlying machine.

## Prerequisites

- Instance admin access
- Another configured worker of the same kind if you want runs to keep executing

## Procedure

1. Open **Instance > Workers**, select the worker, choose **Delete**, and confirm.
2. Wait for active attempts and retained recovery work to complete; usine stops scheduling new work on the worker while retaining its connection details for cleanup.
3. For a fixed machine, delete it at your cloud provider after confirming no retained checkout needs recovery. Provisioned workers run a final cleanup sweep automatically.

## Check the result

Confirm that the worker disappears from the scheduler after its last attempt finishes. If **Worker not configured** appears because retained attempts remain for a deleted worker, either restore the worker to complete recovery or choose **Discard leftovers** and confirm, after verifying that no unpushed work is needed.
