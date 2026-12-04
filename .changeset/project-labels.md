---
"@usine/server": minor
"@usine/config": minor
"@usine/orchestrator": minor
---

A declared label now belongs to one project. usine creates it in the repositories of that project only, two projects can declare the same name with different colors and descriptions, and a repository in no project gets no labels from usine. A maintainer of a project adds, changes, renames, and deletes its labels in the Flow view of the project's **Loops** page; the `/configuration/labels` pages are removed. A label is the configuration entity `label` named `project/label`, as in `usine config edit label widgets/ready-for-agent`, and an exported `usine.yaml` lists a project's labels under `labels` in the project, next to its `lanes`. Loop and lane warnings about undeclared labels read the labels of the loop's or lane's own project. On upgrade, usine copies each existing label into every project whose lanes or loops use it, and a label that no project uses into every project, in one revision that **History** shows; an instance without projects loses its declarations. A `usine.yaml` with the top-level `labels` key no longer imports: move each label into a project. usine still never edits or deletes a label on GitHub. In `@usine/config`, `UsineConfig.labels` moves to `Project.labels`, and the operator API's configuration view has `labels` in each project.
