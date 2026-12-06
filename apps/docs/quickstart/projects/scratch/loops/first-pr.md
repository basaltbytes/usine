---
trigger:
  on: issue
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

Create a branch, make the requested README change, commit it, and push it.
Open a non-draft pull request whose body includes `Closes #{{ item.number }}`.
Do not merge it. Return the pull request URL.
