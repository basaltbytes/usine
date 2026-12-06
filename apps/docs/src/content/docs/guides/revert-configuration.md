---
title: Revert a configuration revision
description: Restore saved configuration values with a new revision.
---

Restore every entity modified by an earlier configuration revision.

## Prerequisites

- A running instance with full web pages enabled (`settings.web_pages: all`)
- Edit access to every entity changed by the target revision

## Procedure

1. Open **Instance > Settings > History**, or open `<Project> > Settings > History` to view revisions scoped to one project (the project, its loops, declared labels, repositories, and project role bindings). Use **Filter** (or the history link on an entity page) to narrow the list to one entity.
2. Locate the revision and inspect the before-and-after diff for each affected entity (the four latest revisions start expanded).
3. Select **Revert**, enter an optional message, and select **Confirm revert**. If a later revision conflicts with the revert, inspect the current values and edit the entity directly instead.

## Check the result

Confirm that a new revision appears in **History** restoring the previous values while keeping both revisions in the log. Runtime validation and worker preflight run on the restored configuration.
