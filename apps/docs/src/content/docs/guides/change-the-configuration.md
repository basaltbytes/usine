---
title: Change the configuration
description: Save an entity change as a configuration revision.
---

Update stored instance or project configuration through the web UI or the local CLI.

## Prerequisites

- A running instance
- The required role for the entity: instance admin for shared settings, agents, workers, and instance access, or project maintainer for loops, project labels, and lanes
- Full web pages enabled (`settings.web_pages: all`) to edit pages other than project **Loops** in the web UI (CLI edits work in either mode)
- Shell access to the instance folder for CLI edits

## Procedure

1. Open the entity in the sidebar:
   - **Loops and project labels**: open `<Project> > Loops` to edit loops in the Flow view drawer and labels in their node popovers, or switch to **List** to open a single loop page and select **Edit**.
   - **Project settings, repositories, and access**: open `<Project> > Settings` (**General**, **Access**, and **History** tabs).
   - **Instance settings, agents, workers, and access**: open the corresponding page under **Instance** in the sidebar.
   - To create an entity, select its **New** button (such as **New loop**, **New agent**, or **New worker**), enter a name, and select **Continue**.

   **Instance > Settings**, `<Project> > Settings`, agent pages, repository pages, and role binding pages open directly as forms (**Save** activates once you change a field, and **Discard changes** restores stored values). Worker pages and single loop detail pages open in read view with an **Edit** button.

2. Update the fields, or switch to **Edit as text** to edit the serialized format directly. As you type, the server checks the draft and shows each problem beside its field, or above the text; a loop form also checks its CEL conditions and references. In the instance settings form, an empty supervisor harness or model shows a message only after you select **Save**. For loops, use **Preview**.
3. Add an optional revision message and select **Save**. A save is one request: when the server refuses it, the form shows each problem at its field. If another revision changed the entity while you were editing, inspect the diff, select **Reload text**, and reapply your edits.

   On a loop's page and in the Flow view, usine asks before you leave with unsaved changes: choose **Keep editing** to stay, or **Discard** to leave without them. If you close or reload the browser tab, the browser asks. If another member deletes a loop while you edit it, you can't save your draft. The loop's page keeps showing the draft so that you can copy it. The Flow view shows only a message that names the loop, and **Discard changes** there drops its draft.
4. To edit an existing entity from the terminal instead, run `usine config edit` from the instance folder:

   ```sh
   EDITOR=vi usine config edit settings instance
   ```

   Save and close the editor. See [Import and export format](/reference/configuration/import-export/) for full snapshots or bulk edits.

## Check the result

Open **Instance > Settings > History** (or `<Project> > Settings > History`) to verify the changed fields, actor, timestamp, and revision message. Live changes apply immediately to new work; see [Revision application](/reference/configuration/config/#revision-application) for preflight and restart requirements.

New loops start paused. See [Revert a configuration revision](/guides/revert-configuration/) to undo a saved change.
