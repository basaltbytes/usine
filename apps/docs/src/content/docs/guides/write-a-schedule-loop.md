---
title: Write a schedule loop
description: Start a loop at a recurring time in a selected time zone.
---

Create a weekly dependency check for the repositories in a project.

## Prerequisites

- A running instance with a project and managed repositories
- An existing agent
- Project maintainer or instance admin access

## Procedure

1. Open **Loops** under your project, select **New loop**, enter `weekly-dependencies`, and select **Continue**.
2. Select the `schedule` stream, set **Cron** to `0 6 * * 1`, set **Time zone** to `Europe/Paris`, and set **Condition (CEL)** to `true`.
3. Select the agent and enter the prompt:

   ```text
   Check {{ repo.name }} for outdated dependencies as of {{ item.tick.scheduledAtLocal }}.
   Open one pull request with the updates and passing repository checks. Do not merge.
   ```

4. Add a repository selector if only some project repositories need the check. Save the loop, review it, and select **Resume**.

## Check the result

Confirm that `weekly-dependencies` appears under **Schedule loops** below the Flow view canvas. At the next Monday 06:00 tick in `Europe/Paris`, one run opens per selected repository under **Runs without a card** on the project board. After downtime, only the latest missed tick fires.

See [Trigger fields](/reference/configuration/loops/#trigger) for cron and time-zone rules. Schedule loops do not use cycle budgets.
