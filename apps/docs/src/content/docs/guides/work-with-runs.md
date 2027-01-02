---
title: Work with runs
description: Approve and follow runs, steer agents, and recover or repeat work.
---

Follow runs from approval through their attempts and outcomes. Use these guides to inspect progress, message, pause, and resume agents, ask the supervisor, and recover or repeat work.

## Read a run's header

The run page and the run drawer have the same header. Its title is the number and title of the issue that the work started from, or the loop for a run without one, such as a scheduled run. The line under it has:

- **The state and the time of the newest attempt**: `Running 22m`. Hover over the state, or press it, for the loop, agent, model, worker, start, time of all attempts, tokens, cost, and run ID. The card also says what a queued, paused, or reconnecting run waits for.
- **The reason**: what asks for an approval, such as `ready-for-agent added by usine-supervisor`, or why the run failed, such as `Out of memory`. Select what asks for the approval to open **Trigger**, which shows the condition, who set each label, and the error if the condition can't be evaluated. Hover over a failure to read its message.
- **The worker, the pull request, the loop, and the model**: the icon before the model is that of the harness. A scheduled run has its schedule in place of the loop. The run page also has the tokens: select them for the usage per pool and session.

The buttons beside the title are the ones that the state calls for. The **More actions** menu (`⋯`) has the rest, the links to GitHub, and **Copy run ID**. On the run page, the run ID in the breadcrumb copies the whole ID too.

## Find the work in progress

In the web UI, each project in the sidebar lists what waits for you, then the runs in progress. A run that belongs to no listed project comes before the first project. In the desktop app, **Running** in the sidebar lists the same work by project. Each row has the harness's icon, the issue, and the time of the newest attempt, or `Approval`, `Question`, `Failed`, `Budget used`, or `Waiting`. A run on the item of a plugin, such as a Sentry issue, has the name of that item instead, also in **Running** on **Overview**. Hover over a row to see the whole title, what the agent does now or why the work waits, the loop, the model, and the worker. Select a row to open its run, or for a used budget, its task. A run that waits for CI isn't listed.

## Follow and steer work

1. [Approve a run](/guides/approve-a-run/)
2. [Follow a run](/guides/follow-a-run/)
3. [Message, pause, or resume a running agent](/guides/message-an-agent/)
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
2. Under the run's title, or in **Needs attention**, select **Pick \<outcome\>** for the outcome that matches the report (requires project operator access). The buttons stay on the run page and in the run drawer after someone dismisses the entry in **Needs attention**.

usine applies that outcome's label changes, records it on the attempt, resolves the failure, and closes the run as succeeded.

## Pool usage warnings

**Needs attention** displays a pool usage warning whenever a billing window is at or above 80% with a future reset time, showing the current percentage and reset timestamp. Select **Dismiss** to hide the warning until usage enters the next band (90%, 95%, or 100%) or the reset time changes, or **Undo** to restore it. A dismissed entry moves to **Dismissed** at once; the project badges in the sidebar follow when the overview is read again, usually within a second. Warnings clear automatically once usage drops below 80% or the reset time passes; scheduling continues normally while a warning is shown.
