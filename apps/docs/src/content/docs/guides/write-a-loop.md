---
title: Write an issue loop
description: Create and preview a loop that starts work on labeled issues.
---

Create a loop that runs an agent on open issues labeled `ready-for-agent` and removes the label when an attempt starts.

## Prerequisites

- A running instance with a project containing your managed repository
- An existing `developer` agent
- Project maintainer or instance admin access
- The `ready-for-agent` label declared in the project's Flow view (**Loops > New label**)

## Procedure

1. Open **Loops** under your project and select **New loop**. Enter `start-dev` as the loop name and select **Continue**.
2. In the **Triggers** section, choose **Issue**, add `ready-for-agent` under **Starts on items with**, and enter this CEL condition:

   ```cel
   item.state == "OPEN" &&
   !item.closedByPullRequestsReferences.nodes.exists(pr, pr.state == "OPEN")
   ```

3. In **Agent task**, select `developer` and enter a prompt describing the expected result:

   ```text
   Complete issue #{{ item.number }}: {{ item.title }}.
   Follow the repository instructions and open a non-draft pull request whose body closes the issue.
   Run the required local checks and push. Do not merge the pull request.
   ```

4. In **Label changes**, configure **At start** to remove `ready-for-agent` so usine removes the label when an attempt starts rather than relying on the agent.
5. In **More settings**, set **Approval** to **Always required** while testing.
6. Check **Preview** against polled items to inspect the rendered prompt and matching repositories. (An unpolled repository has no preview data until its first poll completes.)
7. Save the loop, review its definition, and select **Resume**.
8. Add the `ready-for-agent` label to a test issue on GitHub, then open **Overview** or the task page to inspect and approve the waiting run.

## Check the result

Confirm that the run appears on **Overview** and under **History** on the project's task page, starts once a worker slot is available, renders the issue number and title in **Prompt**, removes `ready-for-agent` at attempt start, and opens a pull request after checks pass.

You can also edit loops from the CLI with `EDITOR=vi usine config edit loop <project>/start-dev`. See [Loops](/reference/configuration/loops/) for every field, or [Write a schedule loop](/guides/write-a-schedule-loop/) for clock-based runs.

## Two loops on one label

Suppose a walkthrough loop and a ticket update loop both start when a pull request gets `ready-for-human`. Neither changes the branch. Set **Item access** to **Shared** in both loops. Leave the trigger label in place. If one loop removes it at the start, the next poll can revoke the other loop's run before its first attempt.

Give each loop a separate completion label. Add it when the run succeeds and list it in that loop's `without` field so the loop skips work it already finished. Use these settings in the walkthrough loop's frontmatter.

```yaml
item: shared
trigger:
  on: github.pr
  label: ready-for-human
  without: [walkthrough-done]
effects:
  - use: github.labels
    on: [succeeded]
    with: { add: [walkthrough-done] }
```

In the ticket update loop, use the same settings with `ticket-updated` in both `without` and `add`. After both runs finish, the pull request has all three labels.
