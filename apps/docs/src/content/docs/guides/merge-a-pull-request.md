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
3. Read the confirmation, which names the pull request, the merge method, and the short SHA of the head that the page shows, then confirm. If a new check changes the method before you confirm, the confirmation closes. Select **Merge** again to confirm the new method.

When usine would refuse the merge, or you lack maintainer access, the button is unavailable. Hover over it, focus it with the keyboard, or select it to open a card with the server's reason. When a run blocks the merge, the card links to the run. Select **Check again** in the card to ask the server again. Board cards offer no merge; only the task page does.

## What usine checks

usine merges only when all of these hold, and otherwise refuses with the reason:

- The pull request's head is the commit that the page showed. A push after your review stops the merge, so you can't merge commits that you didn't read.
- The merge method is the one that you confirmed. When the repository's settings changed it since, usine refuses the merge before it asks GitHub.
- The pull request is open and isn't a draft.
- Its head branch matches none of the project's [`release_branches`](/reference/configuration/projects/#project), such as `changeset-release/*`. usine never merges a release pull request.
- GitHub reports no conflict with the base, and at least one check has reported on the head, and every check and commit status on it has passed. usine's own check runs, such as a walkthrough, don't count, as in the CI wait. When branch protection requires one of them, GitHub refuses the merge itself.
- No run of the task is queued or running. An attempt that starts or finishes after the merge can push to a merged branch. A run that waits for CI on the pull request doesn't stop the merge, since its checks have passed: the CI wait reads the merged pull request with passed checks and completes the run as it does for any passed CI.

GitHub still applies the repository's branch protection rules. When GitHub refuses the merge, usine shows its reason.

## Check the result

The task shows the pull request as merged, and its **History** lists the merge with the method, the head, and the member who merged. usine deletes the head branch when it belongs to the repository, unless GitHub deletes it after a merge itself. These branches stay:

- A branch from a fork.
- The repository's default branch, a protected branch, and a branch that is the base of an open pull request, since GitHub closes the pull requests on a deleted base.
- A branch that moved past the merged head, so its new commits stay.

usine merges with the method that the repository's [`merge_method`](/reference/configuration/projects/#registry-entry) names. Without the setting, usine uses squash when the repository allows it, else merge, else rebase.

## Merge from the supervisor or the CLI

The operation is `mergePullRequest` in the [operator API](/reference/operator-api/), and `mergeCheck` answers whether usine would merge now without merging. Both are tools of `usine mcp`. A supervisor turn that calls `mergePullRequest` stores a permission request that a member answers with **Allow once** or **Deny**: no standing grant covers a merge, so a member reads each pull request before it merges.
