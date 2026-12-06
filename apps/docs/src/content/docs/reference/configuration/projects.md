---
title: Projects and registry
description: Project membership, board lanes, managed repositories, and labels.
---

Create a project with **New project** in the sidebar, and change it on the project's **Settings** page, which opens as a form. A project groups registered repositories under one board and owns its loops and its declared labels. A repository can belong to at most one project; a registered repository without a project has no board or loop execution.

## Project

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | slug | required | Unique lowercase letters and digits separated by single hyphens. |
| `name` | non-blank string | required | Display name in navigation and the board. |
| `repositories` | list of repository names | required | Non-empty, ordered list of unique registered repositories. |
| `lanes` | list of lanes | `[]` | Shared board lanes in display and queue-ranking order. |
| `labels` | list of [label declarations](#label-declaration) | `[]` | Labels that usine creates in the project's repositories. In `usine.yaml` only: the configuration store keeps each one as a `label` entity. |
| `release_branches` | list of branch patterns | `[]` | Head branches of release pull requests, which usine never [merges](/guides/merge-a-pull-request/). In a pattern, `*` matches any characters except `/`, and `**` matches any characters. |

Edit one project with `usine config edit project widgets`:

```yaml
id: widgets
name: Widgets
repositories: [acme/widgets, acme/gadgets]
lanes:
  - name: Ready
    sources: [{ label: ready-for-agent }]
  - name: Review
    sources: [{ label: ready-for-review }]
  - name: Done
    sources: [{ state: pr-merged }, { state: issue-closed }]
release_branches: ["changeset-release/*"]
```

## Lane

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | non-blank string | required | Unique lane name within the project. |
| `sources` | non-empty list | required | Label or item-state sources that place tasks in the lane. |
| `sources[].label` | GitHub label name | omitted | Label matched without case sensitivity and added by a board move into the lane. |
| `sources[].state` | item state | omitted | One of `issue-open`, `issue-closed`, `pr-open`, `pr-closed`, or `pr-merged`. |

Each source sets exactly one of `label` or `state`. A source can appear in only one lane of a project. For example, `{ label: ready-for-agent }` makes a lane accept board moves; `{ state: pr-merged }` makes it reflect a GitHub state.

The board places a task using its current item. Closed or merged items use the first matching state lane. Open items use the first matching label lane, then a matching state lane. During a running attempt, if no current label matches, the board also checks the labels recorded when the run matched. A task with no matching lane appears in **Unmapped**. Without authored lanes, the board shows read-only lanes for repository labels.

Moving a task into a label lane adds that lane's labels and removes the other authored lanes' labels in the current item's repository. It does not close or merge the item. Later label lanes receive higher queue rank when [loop priorities](/reference/configuration/loops/#priority) are equal.

## Registry entry

Register a repository with **New repository** in **Instance > Settings**, under **Repositories without a project**, then add it to a project on the project's **Settings** page. Below its form, the page lists the project's repositories. You can also edit one with `usine config edit repository acme/widgets`.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `owner/name` | required | GitHub repository name, unique without case sensitivity. |
| `tags` | list of non-blank strings | `[]` | Unique tags available to loop selectors. |
| `merge_method` | `merge`, `squash`, or `rebase` | omitted | The method that usine [merges](/guides/merge-a-pull-request/) the repository's pull requests with. Without it, usine uses squash when the repository allows it, else merge, else rebase. usine refuses a merge when the repository doesn't allow the method. |

```yaml
name: acme/widgets
tags: [web, backend]
merge_method: rebase
```

The GitHub App installation must include every managed repository. A loop selector narrows membership within its project and cannot select a repository outside it.

## Label declaration

A declared label belongs to one project, and usine creates it in each repository of that project. Two projects can declare the same name with different colors and descriptions. A repository in no project gets no labels from usine.

Manage a project's declarations in the Flow view of its **Loops** page, or edit one with `usine config edit label widgets/ready-for-agent`. The identifier is the project ID, a slash, and the label name. A project maintainer can add, change, and delete the labels of the project.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | string, up to 50 characters | required | Label name without surrounding whitespace, unique in its project without case sensitivity. |
| `color` | six hexadecimal digits | omitted | GitHub color without the leading hash character. |
| `description` | string, up to 100 characters | omitted | Description shown on GitHub. |

```yaml
name: ready-for-agent
color: "0e8a16"
description: Ready for an agent
```

Quote colors so YAML reads them as strings. Polling creates a project's missing declared labels and lane labels in its repositories. Different existing colors or descriptions produce warnings. usine never edits or deletes an existing GitHub label: a deleted declaration leaves the label on GitHub, and a renamed one creates the new name and leaves the old label in place.

In an exported `usine.yaml`, a project's declarations are its `labels`, next to its `lanes`:

```yaml
projects:
  - id: widgets
    name: Widgets
    repositories: [acme/widgets]
    labels:
      - name: ready-for-agent
        color: "0e8a16"
```

### Upgrade from instance labels

Earlier versions declared labels once for the whole instance, under a top-level `labels` key. An import of a file with entries under that key fails with a message that names the project's `labels`.

When usine first opens a database that an earlier version wrote, it moves the labels in one revision, which **History** shows:

- Each label is copied into every project whose lanes or loops use it. A label that no project uses is copied into every project.
- A label that lanes or loops use is also copied into the project of a quarantined loop that names it.
- A stored version 1 configuration keeps its labels until the server converts its repositories to projects at startup. The labels go into those projects in that revision.
- An instance without repositories or projects loses its declarations.

Before you upgrade:

1. Stop the running server. A server of the earlier version can't read the database after any command of the new version opened it.
2. Back up `.usine/runtime.sqlite`, as in [Back up instance state](/guides/back-up-instance-state/). To go back to the earlier version, restore this copy.

After the move, **Revert** refuses a revision from before it that changed a label.
