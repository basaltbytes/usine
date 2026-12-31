---
title: Approve a run
description: Inspect a waiting run and allow its first attempt to start.
---

Approve a run that requires inspection before its first attempt starts.

## Prerequisites

- A run in the `Waiting` state
- Project operator access or a higher role

## Procedure

1. Open the approval entry in **Needs attention**, or select the waiting run under **History** on the task page. The entry names the item that the run is for and links to it: the issue or pull request, or the item of a plugin, such as a Sentry issue.
2. Inspect the **Prompt** and **Trigger** tabs in the run drawer (or **Prompt** and **Trigger** in the run page outline) to review the rendered prompt and the saved item state. The run's header says what asks for the approval, such as `ready-for-agent added by usine-supervisor`; **Trigger** also shows the condition and who set each label.
3. Select **Approve**. If the work should not run, [cancel the run](/guides/cancel-a-run/) instead.

## Check the result

Confirm that the run moves to **Queued** and starts once a worker slot is available; its trigger record stores the approver and timestamp. If the GitHub item changes before you approve, a new matching state supersedes the waiting run, while a state that stops matching the trigger revokes it.
