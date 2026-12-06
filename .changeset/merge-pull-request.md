---
"@usine/core": minor
"@usine/config": minor
"@usine/engine": minor
"@usine/github": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

A project maintainer can merge a task's pull request from its task page with **Merge**, which sends the head that the page shows and confirms the pull request, the merge method, and the head's short SHA. usine refuses the merge, and the button says why, when the head moved, the pull request is closed, a draft, or a release pull request, it conflicts, a check on the head hasn't passed (usine's own check runs, such as a walkthrough, don't count), or a run of the task is queued or running. A project's `release_branches` lists the head branch patterns that usine never merges, and a repository's `merge_method` names the method, else usine uses squash when the repository allows it, else merge, else rebase. The task's history lists each merge, and usine deletes the head branch when it belongs to the repository, unless it is the default branch, a protected branch, or the base of an open pull request. The operator API adds `mergePullRequest` and `mergeCheck` at `/api/projects/:owner/:repository/pulls/:item/merge`, which `usine mcp` serves as tools; a supervisor turn's merge is a permission request that only **Allow once** answers. `@usine/core` adds `@usine/core/merge`, `@usine/github` adds `GitHubMerges` at `@usine/github/merge`, `@usine/engine` stores merges in `usine_pull_request_merges` through `PullRequestMerges` at `@usine/engine/pull-request-merges`, and `@usine/orchestrator` adds `PullRequestMerger` and `TaskView.merges`.
