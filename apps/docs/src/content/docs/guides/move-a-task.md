---
title: Move a task on the board
description: Route a task by changing its current item's GitHub labels.
---

Move a task to another configured label lane so its matching loop can start.

## Prerequisites

- A project with configured label lanes
- Project operator access or a higher role

## Procedure

1. Open `<Project> > Board` and locate the task (expand **Unmapped** if it matches no lane), or open the task page directly.
2. Check the card's repository and current item; for tasks with linked issues and pull requests, label changes apply to the current item.
3. Drag the card to another label lane, select **Move to** from the card menu, or select **Move to** in the task page header. Read-only state lanes cannot accept moves that would change GitHub state.

## Check the result

Confirm that the current item gains the destination lane's labels and loses labels belonging to other authored lanes. On the next poll, any matching active loop opens a run. Moving a task does not close an issue or merge a pull request.

Arrows between lanes show matching loops along with their pause, queue, running, or approval state. See [Lane](/reference/configuration/projects/#lane) for lane placement rules.
