---
title: Loops and agents
description: Define automated work, edit loops and labels in the Flow view, and manage configuration revisions.
---

Loops select GitHub items and start agent runs. These guides cover writing loops and agents, connecting review and fix cycles, editing stored configuration, and pausing loops.

## Define work

1. [Write an issue loop](/guides/write-a-loop/)
2. [Write a schedule loop](/guides/write-a-schedule-loop/)
3. [Write an agent](/guides/write-an-agent/)
4. [Connect review and fix loops](/guides/review-fix-loops/)

## Manage configuration

1. [Change the configuration](/guides/change-the-configuration/)
2. [Revert a configuration revision](/guides/revert-configuration/)
3. [Pause a loop](/guides/pause-a-loop/)

## Flow view

Each project's **Loops** page opens on the **Flow** view (visible in both full and essential mode), which maps the project's declared labels and each loop's [label changes](/reference/configuration/loops/#label-changes) from top to bottom in lane order. Switch to **List** in the top header for a tabular view of all loops.

- **Labels** are arranged in lane order (followed by labels without a lane). Dashed connectors point from a label to loops that start on it; solid colored lines point from a loop's label-change rows to the labels they add. Selecting or hovering a node highlights only its connected labels and loops. Each label and loop shows the mark of where its items come from, such as GitHub or Sentry, beside the issue or pull request icon.
- **Loop cards** show the loop name, item kind (**Issue** or **PR**), agent and model, any extra start or skip labels, and one row per configured label-change moment (**At start**, named outcomes, **CI passes**, **Question**, and **Blocked**). Schedule loops, loops on a stream without labels (with the name of the stream, such as `sentry.issue`), and unloaded loops appear beneath the canvas.
- **Editing loops**: Project maintainers can select a loop card to open the loop drawer on the right, with collapsible sections for **Triggers**, **Agent task**, **Label changes**, and **More settings**. The condition, prompt, and priority fields share a unified payload field picker (**field** or Ctrl+Space); **Write in a larger editor** expands the prompt over the canvas. **Pause** and **Resume** in the drawer header take effect immediately without waiting for **Save**. (**Edit agent** in **Agent task** is hidden when `settings.web_pages: essential`.)
- **Editing labels**: Project maintainers can select any label node (or **New label** at the bottom) to edit its **Name**, **Color**, **Description**, and **Lane** in a popover. Renaming a label updates every loop in the project that uses it as a draft.
- **Saving drafts**: Changes to labels, lanes, and loops stay as drafts until you select **Save** in the sticky header (or **Discard** to revert them). If another revision modifies a loop, label, or lane before you save, the header reports the conflict and lets you reload the affected item without losing unrelated drafts. If you leave the Flow view with unsaved drafts, choose **Keep editing** to stay or **Discard** to drop them. If another member deletes a loop that has a draft, a message above the canvas names the loop. **Save** then writes the other drafts, and **Discard changes** drops the draft of the deleted loop.
- **Reading without edit access**: Members who can't change the project's loops see the same page read-only. Select a loop card to read its settings and prompt, or a label to highlight its lines. **New loop**, **Save**, and the label and label-change forms don't appear.
