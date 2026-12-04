---
title: Loops and agents
description: Define automated work, follow its label changes, and manage configuration revisions and loop state.
---

Loops select work and start agent runs. These guides cover triggers, agent definitions, review workflows, the Flow view of a project's label changes, and changes to stored configuration.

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

**Configuration > Loops > Flow** draws the [label changes](/reference/configuration/loops/#label-changes) of one project's loops, so you can follow an item from label to label without opening each loop. Choose the project under **Project**. Lane order is per project.

- The project's labels are in one row in lane order, and labels that are in no lane come last.
- Each loop is under the first label in that order that it starts on. Its header lists the other labels it starts on after **also on**, and the labels it skips items with after **without**.
- A loop has one row for each moment at which usine changes labels: **At start**, **CI passes**, **CI passes, on the pull request** for the `pull_request` change of an issue loop, each named outcome, **Question**, and **Blocked**. A moment that changes no label has no row.
- A line goes from a row to each label that usine adds at that moment, in the label's color. A row lists the labels that it removes as text, without a line.
- **No loop uses this label** is above a label that no loop adds, starts on, or removes. **Added by hand** is above a label that loops start on and no loop adds.
- Point at a label, a loop, or a line, or select it, to fade everything that isn't linked to it: for a label, the loops that start on it, the lines into it, and the labels that those loops add.
- Schedule loops change no labels, so they're listed by name under the canvas. A loop that didn't load is shown under them with its error.

The view opens at full size when the flow fits the canvas, and zoomed out to the canvas width when it doesn't. When the project has more labels than fit, drag the canvas or scroll sideways in it. **Fit the flow in view** zooms out to show everything. Tab moves through the labels, the loops, and their rows in reading order, Enter opens what has the focus, and Escape closes it.

### Change label changes in the Flow view

Project maintainers can change label changes in the Flow view; other members see it without editing controls.

1. Select a row to open its label changes beside it. Remove a label with its **×** button, or add a declared label with the **+** menu of **Adds** or **Removes**. A label can't be in both.
2. To change everything about a loop's labels, select the loop. Its side panel lists the labels it starts on and skips, every moment, including those that change no label, and its outcomes. Select **Add outcome** to add one; an outcome needs a name and a description of when the agent picks it. An issue loop with a CI policy can't declare outcomes.
3. The page header shows how many loops you changed. Select **Save** to write each changed loop as a configuration revision, or **Discard** to drop every change.

If another revision changed a loop after the page read it, Save keeps that loop's changes as a draft, marks it **Not saved**, and saves the other loops. Select the loop, review the newer revision, and select **Reload loop**. The view reads the newer revision and applies each of your edits to it again: the labels you added or removed at each moment and in the trigger, the outcomes you added, renamed, or removed, and the descriptions you changed. The other member's changes stay, including the description of an outcome that you renamed but didn't describe again. The view drops an edit that the newer revision rules out, such as a change to an outcome that it removed. When the newer revision already has an outcome with the name that you gave an outcome, the view keeps the other member's outcome and drops your edits of that name. Review the result, then save again. Adding or removing a start label can move the loops to the right of that loop. When the server refuses a loop, its message is on the row or field that it concerns. To change a loop's prompt, agent, CI policy, or condition, select **Open the loop's editor** in the side panel.
