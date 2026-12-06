---
title: Merge a pull request
description: Merge a task's pull request at the head that you reviewed, with the checks usine makes first.
---

Merge a task's pull request from its task page after you review it in usine, with the walkthrough or the **Files** tab.

## Prerequisites

- Project maintainer access or a higher role.
- An open pull request in a repository of the project. Its checks have passed, and GitHub reports that it can merge.

## Procedure

1. Open the task and review the pull request.
2. Select **Merge** in the task header. A task with several open pull requests has a **Merge #N** button for each one.
3. Read the confirmation, which names the pull request, the merge method, and the short SHA of the head that the page shows, then confirm.

When usine would refuse the merge, the button is disabled and says why.

## What usine checks

usine merges only when all of these hold, and otherwise refuses with the reason:

- The pull request's head is the commit that the page showed. A push after your review stops the merge, so you can't merge commits that you didn't read.
- The pull request is open and isn't a draft.
- Its head branch matches none of the project's [`release_branches`](/reference/configuration/projects/#project), such as `changeset-release/*`. usine never merges a release pull request.
- GitHub reports no conflict with the base, and at least one check has reported on the head, and every check and commit status on it has passed, the run check runs of usine included.
- No attempt is running on the task. A loop that finishes after the merge can push to a merged branch.

GitHub still applies the repository's branch protection rules. When GitHub refuses the merge, usine shows its reason.

## Check the result

The task shows the pull request as merged, and its **History** lists the merge with the method, the head, and the member who merged. usine deletes the head branch when it belongs to the repository, unless GitHub deletes it after a merge itself. A branch from a fork stays.

usine merges with the method that the repository's [`merge_method`](/reference/configuration/projects/#registry-entry) names. Without the setting, usine uses squash when the repository allows it, else merge, else rebase.

## Merge from the supervisor or the CLI

The operation is `mergePullRequest` in the [operator API](/reference/operator-api/), and `mergeCheck` answers whether usine would merge now without merging. Both are tools of `usine mcp`. A supervisor turn that calls `mergePullRequest` stores a permission request that a member answers with **Allow once** or **Deny**: no standing grant covers a merge, so a member reads each pull request before it merges.
