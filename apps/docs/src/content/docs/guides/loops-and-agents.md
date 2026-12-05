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

A project's **Loops** page opens on the Flow view, which draws the [label changes](/reference/configuration/loops/#label-changes) of that project's loops, so you can follow an item from label to label without opening each loop. Each project has its own **Loops** page in the sidebar, and the project comes from the page's address. Lane order is per project.

The flow reads from top to bottom:

- The project's labels are stacked in lane order, and labels that are in no lane come last.
- Each loop is below the first label in that order that it starts on, and loops that start on the same label are side by side. A dashed connector goes from that label down into the loop's card. A loop that starts on other labels has a connector from each of them too, along the gutter at the right, and its card lists them after **Also starts on**. The labels it skips items with are after **Skips items with**. Both lines show each label's name in its color.
- A card's header has the loop's name, **Issue** or **PR** for the kind of item it runs on, and its agent: the agent's name, its harness's mark, and its model.
- A card has one row for each moment at which usine changes labels, in this order: **At start**, each named outcome, **CI passes**, **Question**, and **Blocked**. An issue loop's change on its pull request when CI passes is a second **CI passes** row marked **PR**. Each row starts with the icon of its kind of moment: a play mark for the start, split arrows for an outcome, a check for CI, a question mark, and a hand for a blocker. A moment that changes no label has no row on the card.
- A row shows `+` before each label that usine adds, in the label's color, and `−` before each label that it removes, in grey. A solid line goes from the row to each label that it adds, in the label's color, and ends in an arrowhead at the label. A line to a later label goes down into it. A line to the loop's own label or an earlier one goes back up the gutter at the right, each on its own track, into the label's side.
- Each label has a colored edge: its GitHub color, or, for a label that declares none, a color picked by its place in the order, so that neighboring labels differ. Its lines and connectors have the same color.
- A label shows an issue icon, a pull request icon, or both, for the kinds of item that loops put it on, start on it, or take it off: the item that a loop's trigger names, or the pull request for the pull request change of an issue loop.
- **No loop uses this label** is on a label that no loop adds, starts on, or removes; it shows no item icon. **Added by hand** is on a label that loops start on and no loop adds.
- Point at a label, a loop, a line, or a connector, or select it, to fade everything that isn't linked to it: for a label, the loops that start on it with their connectors, the lines into it, and the labels that those loops add.
- Schedule loops change no labels, so they're listed by name under the canvas. A loop that didn't load is shown under them with its error.

The view opens at full size, centered, when the flow fits the page's width, and zoomed out to that width when it doesn't. The page scrolls down a tall flow; drag the canvas to move it, and pinch on a trackpad to zoom. The zoom buttons are at the top left of the canvas, and **Fit the flow in view** zooms to show everything, beside the drawer when one is open. Tab moves through the flow in reading order: a label, the loops below it, their rows, then the next label. Enter opens what has the focus, and Escape closes it.

### Edit a loop in the Flow view

Project maintainers can edit loops in the Flow view; other members see the same view and drawer with the values and without editing controls.

Select a row of a card to open its label changes beside it. Remove a label with its **×** button, or add a declared label with the **+** menu of **Adds** or **Removes**. A label can't be in both.

Select a loop's card to open its drawer, which floats over the right side of the page, below the row at the top of the page. When the card would be under the drawer, the canvas moves it into view, and it does the same for a card that Tab reaches while the drawer is open. The drawer's header has the loop's name, **Issue** or **PR**, and its state, **Active** or **Paused**, with **Pause** or **Resume**. Pause applies at once; Resume first shows how many items the loop matches now. Neither waits for **Save**. The drawer has four sections, open at first; select a section's title to close or open it:

- **Triggers**: whether the loop runs on issues or pull requests, the labels it starts on, the labels it skips items with, and its condition in CEL, with the payload fields of its stream.
- **Agent task**: the agent, chosen from the roster, with its harness's mark and model, and **Edit agent** to open the agent's page. Then the prompt, shown as Markdown with each `{{ }}` field outlined. Select the prompt to edit it, and **Done** to show it again. Under the editor, select **field** or press Ctrl+Space to search the item's fields, grouped by object, and insert one at the cursor. The condition and priority fields have the same list. **Write in a larger editor** opens the prompt over the canvas, beside the drawer.
- **Label changes**: every moment at which usine changes labels, in four parts, each under a rule: **start**, **outcomes**, **ci**, and **stops**. Each moment is a row, with **No label changes** when it changes none; an outcome shows when the agent picks it. **ci** says so when the loop doesn't wait for CI. Select a row to edit its changes in a popover beside the drawer; an outcome can also be renamed, described, or removed there. **Add outcome** is under the outcomes. An issue loop that waits for CI can't declare outcomes. A loop without label changes shows **No label changes**, and **Add label changes** shows its moments.
- **More settings**: approval, with its condition when it depends on one; **Wait for CI after the agent pushes**, with the fix loop and the timeout; the cycle limit; permissions; and the priority.

The row at the top of the page stays in view while the page scrolls, and shows **Unsaved changes** while you have any, then the result of the save in the same place. Select **Save** to write each changed loop, label, and the project's lanes as configuration revisions, or **Discard** to drop every change. While you have unsaved changes, the page asks before you go to another page, the List view, or another project, and the browser asks before it closes or reloads the tab. As you edit, the server checks the loop without saving it, and a problem shows under the field or on the row that it concerns.

If another revision changed a loop after the page read it, Save keeps that loop's changes as a draft, marks it **Not saved**, and saves the other loops. Select the loop: its drawer shows what the newer revision changed. **Reload loop** reads the newer revision and drops your changes to that loop, except the label renames of the page, which the loop takes again; make the other changes again, then save. When the server refuses a loop, its message is on the row or field that it concerns.

### Edit a label in the Flow view

Select a label to edit it in a popover beside it. The popover has these fields:

- **Name**: a new name also changes every loop of the project that starts on the label, skips items with it, adds it, or removes it. The trigger's condition and the prompt keep their text.
- **Color**: **No color** to let GitHub pick one, one of GitHub's colors, or **Custom color** to choose any other.
- **Description**: at most 100 characters.
- **Lane**: the board column of the label, from the project's lanes. Type a new name to add a lane; clear the field to take the label out of its lane, and a lane left without a source is removed.

Select **Done** to apply the fields, or **Cancel** or Escape to close the popover without them. **Delete label** asks first, then deletes the label's declaration and takes it out of its lane; loops that use it keep it, and the label stays on GitHub. A label that loops use without declaring it has **Declare label** instead of **Done**. **New label**, below the last label, opens the same form for a new label.

Label changes are drafts that **Save** writes with the loops: first the new and changed labels, then the project's lanes, then the loops, and last the deleted labels. A rename creates the label with the new name and deletes the old one. The old label is deleted only once the new one exists and every loop and the lanes that used the old name are saved; until then the page keeps the delete as an unsaved change. If another revision changed a label or the lanes after the page read them, the page says so above the canvas; **Reload label** or **Reload lanes** reads the configuration again and drops that change. Reloading a renamed label that no save wrote also gives the loops and the lanes of the page the old name back. The Reload buttons wait while a save runs.

The labels are the project's own: another project can declare the same name with another color. A project maintainer can add, rename, recolor, describe, declare, or delete a label and change its lane; other members select a label only to show its lines.
