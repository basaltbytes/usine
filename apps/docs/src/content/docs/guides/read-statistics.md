---
title: Read instance statistics
description: Inspect completed tasks, loop timing, usage, and worker capacity.
---

Inspect task throughput, timing, token usage, and worker utilization across completed work.

## Prerequisites

- Full web pages enabled (`settings.web_pages: all`; **Overview** hides **Statistics** in essential mode)
- Viewer access or higher on the projects you want to inspect, and instance admin access for worker statistics

## Procedure

1. Open **Overview** and choose a statistics window: 7 days, 30 days, or all stored runs.
2. Review **Tasks done**, **Time per task**, **First time right**, **Tokens per task**, and **Models**. Select any task dot to open its task page.
3. Expand **Details** for run outcomes, attempt durations, loop and agent totals, queue wait times, worker utilization, and daily machine starts (in UTC).

## Check the result

Confirm that switching windows updates all charts and counts; any missing timing or pricing is noted beneath the summary rather than skewing averages.

How metrics are calculated:

- **Completed tasks**: tasks with a pull request merged during the selected UTC window and at least one usine run. Task time spans from the first run to the last closed run (capped at merge time), excluding human merge wait. Windows longer than 62 days group by week.
- **First time right**: tasks where no loop succeeded more than once on the same item.
- **Models**: compares the models used by the agent that ran the first attempt on the most tasks, using the same calculations as [Compare models](/guides/write-an-agent/#compare-models).
- **Worker utilization**: divides occupied attempt time by available slot time based on configuration revisions.
- **Memory kills**: shown beside **First time right** when any attempt on a merged task in the window experienced container OOM kills.
