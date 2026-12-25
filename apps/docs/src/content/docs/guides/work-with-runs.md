---
title: Work with runs
description: Approve and follow runs, steer agents, and recover or repeat work.
---

Follow runs from approval through their attempts and outcomes. Use these guides to inspect progress, intervene in live sessions, ask the supervisor, and recover or repeat work.

## Follow and steer work

1. [Approve a run](/guides/approve-a-run/)
2. [Follow a run](/guides/follow-a-run/)
3. [Message a running agent](/guides/message-an-agent/)
4. [Ask the supervisor](/guides/ask-the-supervisor/)
5. [Run the supervisor on your computer](/guides/run-the-supervisor-on-your-computer/)
6. [Answer an agent question or blocker](/guides/answer-an-agent/)

## Stop or repeat work

1. [Cancel a run](/guides/cancel-a-run/)
2. [Retry a failed run](/guides/retry-a-run/)
3. [Run completed work again](/guides/run-again/)

## Inspect results

1. [Export a run](/guides/export-a-run/)
2. [Move a task on the board](/guides/move-a-task/)
3. [Merge a pull request](/guides/merge-a-pull-request/)
4. [Read instance statistics](/guides/read-statistics/)

## Pick an outcome

When a loop declares named [outcomes](/reference/configuration/loops/#outcomes), the agent selects one with `[usine:outcome <name>]` at the start of its final report. If the report omits a valid outcome marker or GitHub refuses the outcome's label changes, the run fails in **Needs attention** and lists the loop's outcomes under **Pick the outcome**.

1. Open the run and read the agent's report under **Final report**.
2. In **Needs attention**, select the outcome that matches the report (requires project operator access).

usine applies that outcome's label changes, records it on the attempt, resolves the failure, and closes the run as succeeded.

## Pool usage warnings

**Needs attention** displays a pool usage warning whenever a billing window is at or above 80% with a future reset time, showing the current percentage and reset timestamp. Select **Dismiss** to hide the warning until usage enters the next band (90%, 95%, or 100%) or the reset time changes, or **Undo** to restore it. A dismissed entry moves to **Dismissed** at once; the project badges in the sidebar follow when the overview is read again, usually within a second. Warnings clear automatically once usage drops below 80% or the reset time passes; scheduling continues normally while a warning is shown.
