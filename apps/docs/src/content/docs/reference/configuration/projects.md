---
title: Projects and registry
description: Project membership, board lanes, managed repositories, and declared project labels.
---

Create a project with **New project** in the sidebar and edit it on `<Project> > Settings` (which opens directly as a form). A project groups registered repositories onto one board and owns its loops and declared labels. Each repository belongs to at most one project; unregistered or unassigned repositories have no board or loop execution.

## Project

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | slug | required | Unique lowercase letters and digits separated by single hyphens. |
| `name` | non-blank string | required | Display name in navigation and on the board. |
| `repositories` | list of repository names | required | Non-empty ordered list of unique registered repositories. |
| `lanes` | list of lanes | `[]` | Board lanes in display and queue-ranking order. |
| `labels` | list of [label declarations](#label-declaration) | `[]` | Labels usine creates in the project's repositories (`usine.yaml` only; stored individually as `project/label` entities). |
| `release_branches` | list of branch patterns | `[]` | Head branches of release pull requests, which usine never [merges](/guides/merge-a-pull-request/). In a pattern, `*` matches any characters except `/`, and `**` matches any characters. |

Edit a project from the CLI with `usine config edit project widgets`:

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
| `sources[].label` | GitHub label name | omitted | Case-insensitive label matched by the lane and added when moving a card into it. |
| `sources[].state` | item state | omitted | One of `issue-open`, `issue-closed`, `pr-open`, `pr-closed`, or `pr-merged`. |

Each source sets either `label` or `state` and can belong to only one lane in a project.

The board places each task according to its current item: closed or merged items use the first matching state lane, while open items use the first matching label lane followed by any matching state lane. Tasks matching no lane appear in **Unmapped** (projects with no configured lanes display read-only lanes from repository labels). Trigger events also record the originating board lane name so task **History** preserves the lane even if you rename it later.

Moving a card to a label lane adds that lane's labels and removes labels from other authored lanes on the current item without closing or merging it. Later label lanes have higher queue rank when [loop priorities](/reference/configuration/loops/#priority) tie.

## Registry entry

Register a repository in **Instance > Settings** (**Repositories without a project** > **New repository**), then add it to a project on `<Project> > Settings`. To change its tags or its **Merge method**, open the repository from `<Project> > Settings`. You can also edit one with `usine config edit repository acme/widgets`.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `owner/name` | required | GitHub repository name (unique, case-insensitive). |
| `tags` | list of non-blank strings | `[]` | Unique selector tags available to loops. |
| `merge_method` | `merge`, `squash`, or `rebase` | omitted | The method that usine [merges](/guides/merge-a-pull-request/) the repository's pull requests with. Without it, usine uses squash when the repository allows it, else merge, else rebase. usine refuses a merge when the repository doesn't allow the method. |

```yaml
name: acme/widgets
tags: [web, backend]
merge_method: rebase
```

The GitHub App installation must include every managed repository. Loop selectors only narrow repositories already in the loop's project.

## Label declaration

Declared labels belong to a project (`project/label`), and usine creates missing declared labels and lane labels in every repository of that project. Separate projects can declare the same label name with different colors and descriptions.

Manage declared labels in the Flow view of `<Project> > Loops` (available to project maintainers), or edit one with `usine config edit label widgets/ready-for-agent`.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | string (≤ 50 chars) | required | Trimmed label name, unique per project (case-insensitive). |
| `color` | 6 hex digits | omitted | GitHub hex color without `#` (quote in YAML). |
| `description` | string (≤ 100 chars) | omitted | Label description shown on GitHub. |

```yaml
name: ready-for-agent
color: "0e8a16"
description: Ready for an agent
```

usine creates missing labels during polling and warns on mismatched colors or descriptions, but never modifies or deletes existing GitHub labels. A declared label that usine can't create shows in **Needs attention**, such as **Label ready not created in acme/api**, with GitHub's reason and a **Labels** button that opens the repository's labels on GitHub; triggers keep running. In exported `usine.yaml`, each project lists its declared labels under `projects[].labels`:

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

Imports containing a top-level `labels` key fail with a message pointing to per-project `labels`. When upgrading an older database, stop the server and back up `.usine/runtime.sqlite` first; on startup, usine migrates instance labels into the projects whose lanes or loops reference them (recorded as a single revision in **Instance > Settings > History**; revisions from before the migration that edited labels cannot be reverted).
