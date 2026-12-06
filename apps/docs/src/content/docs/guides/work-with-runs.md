---
title: Work with runs
description: Approve and follow runs, steer agents, and recover or repeat work.
---

Follow work from approval through its attempts and outcome. Use these guides to intervene in a run, repeat work, and inspect results across the instance.

## Follow and steer work

1. [Approve a run](/guides/approve-a-run/)
2. [Follow a run](/guides/follow-a-run/)
3. [Message a running agent](/guides/message-an-agent/)
4. [Ask the supervisor](/guides/ask-the-supervisor/)
5. [Answer an agent question or blocker](/guides/answer-an-agent/)

## Stop or repeat work

1. [Cancel a run](/guides/cancel-a-run/)
2. [Retry a failed run](/guides/retry-a-run/)
3. [Run completed work again](/guides/run-again/)

## Inspect results

1. [Export a run](/guides/export-a-run/)
2. [Move a task on the board](/guides/move-a-task/)
3. [Merge a pull request](/guides/merge-a-pull-request/)
4. [Read instance statistics](/guides/read-statistics/)

## Overview history

The overview lists every selected board task, including completed tasks in the Done lane. Each card includes its run count, total usage, and the run summaries needed for its current state and actions. The task list shows each loop's latest state and totals across the task's complete history.

The overview response includes every open run and the latest 50 closed runs across the instance. Needs attention includes unresolved failures even when they are older than this list. Open a task or a run to read its complete history and prompts. The board card's **Run history** menu loads the task's full run list when you open it.

## Pick a run's outcome

A loop can declare named [outcomes](/reference/configuration/loops/#outcomes), and the agent picks one with `[usine:outcome <name>]` at the start of its final report. When the report has no marker, names an outcome that the loop doesn't declare, or GitHub refuses the outcome's label change, the run fails with an agent failure in **Needs attention**. The entry lists the loop's outcomes under **Pick the outcome**.

1. Open the run and read the agent's report under **Final report**, after the failure.
2. In the **Needs attention** entry, select the outcome that matches the report.

usine applies the outcome's label change, records it on the attempt, resolves the failure, and closes the run as succeeded. The run page shows the outcome that you picked. If the run or the loop's outcomes changed since the entry loaded, usine refuses the pick; refresh the run and pick again. Members with operate access can pick an outcome, and the operator API exposes the action as `POST /api/runs/{runId}/pick-outcome` with the failed `attemptId` and the `outcome`.

## Pool usage warnings

**Needs attention** shows a pool usage warning when a primary or secondary window reaches 80% and its reset time is in the future. The entry shows the current percentage and reset time.

Select **Dismiss** to hide the warning within its usage band: 80–89%, 90–94%, 95–99%, or 100% and above. Fractional percentages stay in the band below the next threshold. For example, a warning dismissed at 80% stays dismissed through 89.9% and appears again at 90%. A changed reset time also makes it appear again. **Undo** restores a dismissed warning.

A report below 80% or reaching the reset time clears the warning. Pool warnings provide information; scheduling continues.
