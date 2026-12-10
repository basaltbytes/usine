---
trigger:
  on: github.issue
  label: ready-for-agent
  if: >-
    item.state == "OPEN" &&
    !item.closedByPullRequestsReferences.nodes.exists(pr, pr.state == "OPEN")
labels:
  on_start:
    remove: [ready-for-agent]
approval: required
agent: developer
---

Complete issue #{{ item.number }}: {{ item.title }}.

Create a branch, implement the issue following the repository instructions,
run local checks, and push your commits. Open a non-draft pull request whose
body includes `Closes #{{ item.number }}`. Do not merge it.
