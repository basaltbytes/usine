---
title: Change the configuration
description: Save an entity change as a configuration revision.
---

Change stored configuration through an entity form or the local CLI.

## Prerequisites

A running instance and the role required for the entity: instance admin for settings and shared entities, or project maintainer for loops and lanes. Local CLI changes require access to the instance folder.

## Procedure

1. Open the page that lists the entity, under its project or under **Instance** in the sidebar, and select the entity to change. To create an entity, select the **New** button at the right of the list's title, such as **New loop**, then enter a name and select **Continue**. On an empty list, the button is in the empty state. To change a loop, a worker, or a label, select **Edit**. The page of an agent, a repository, or a role binding, a project's **Settings** page, and **Instance > Settings** have no **Edit** button: they open as a form, and **Save** is available after you change a field.
2. Change the fields. Use **Edit as text** for the entity's serialized representation. Review validation errors and, for loops, **Preview**.
3. Add a revision message if useful and select **Save**. On a page that opens as a form, **Discard changes** restores the stored values. If another revision changed the entity first, inspect the diff, use **Reload text**, and reapply your draft. When a save takes more than a few seconds, the form shows the step it runs, such as checking the workers; see [revision application](/reference/configuration/config/#revision-application).
4. For a local edit of an existing entity, run the matching command from the instance folder instead:

   ```sh
   EDITOR=vi usine config edit settings instance
   ```

   Save and close the editor. Use [import and export](/reference/configuration/import-export/) for a complete configuration snapshot or bulk changes.

## Check the result

Open the entity’s **History** and confirm its changed fields, actor, time, and revision message. Accepted live changes apply to new work. CLI storage success can precede runtime acceptance; check [revision application](/reference/configuration/config/#revision-application) for preflight and restart requirements.

New loops start paused. [Revert a configuration revision](/guides/revert-configuration/) to restore a saved value.
