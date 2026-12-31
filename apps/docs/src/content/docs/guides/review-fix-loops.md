---
title: Connect review and fix loops
description: Route pull requests between review and fixes, with CI completion handled by usine.
---

Connect a review loop and a fix loop using declared project labels, and let usine wait for CI after fixes.

## Prerequisites

- Project maintainer or instance admin access
- A project with `reviewer` and `developer` agents, repository CI, and the declared labels `ready-for-review`, `agent-review-findings`, and `ready-to-merge`
- GitHub App permission **Actions: read-only** for failed job logs and private workflow runs, or **Actions: read and write** to rerun workflows.
- For CI refunds on private repositories, grant the GitHub App **Commit statuses: read-only**. Setup requests this optional permission. For an existing App, enable it in the App settings and approve the change on the installation. The next shared token includes the grant. If GitHub refuses to return commit statuses, usine still starts a fix for failed check runs but charges the cycle even when those runs also fail on the base branch.

## Procedure

1. Open **Loops** under your project and create a `review-pr` loop on the **Pull request** stream using agent `reviewer` and **Read** permissions. Add `ready-for-review` under **Starts on items with** and set the CEL condition to:

   ```cel
   item.state == "OPEN" && !item.isDraft
   ```

2. In the review prompt, instruct the agent to fetch and verify `{{ item.headRefOid }}`, review that commit, check the live head again before posting a `COMMENT` review, and report merge conflicts as findings.
3. Under **Label changes** in the Flow view drawer (or in text mode), remove `ready-for-review` at start and declare outcomes for review results:

   ```yaml
   labels:
     on_start:
       remove: [ready-for-review]
     outcomes:
       passed:
         when: You posted the review and it has no blocking finding.
         add: [ready-to-merge]
         remove: [agent-review-findings]
       findings:
         when: You posted a review with at least one blocking finding.
         add: [agent-review-findings]
       head-moved:
         when: The pull request head is ahead of the commit you were asked to review.
         add: [ready-for-review]
   ```

   usine appends the outcome markers and `when` descriptions to the prompt automatically. The agent starts its final report with the matching marker (for example, `[usine:outcome findings]`), and usine applies that outcome's label changes when the run succeeds. If the agent omits a valid marker, the run fails in **Needs attention** so you can pick the outcome manually. See [Outcomes](/reference/configuration/loops/#outcomes).

   Because the GitHub App uses a shared identity, agent reviews do not grant independent GitHub approvals.

4. Create an `act-on-findings` loop on the **Pull request** stream with agent `developer` and **Write** permissions. Add `agent-review-findings` under **Starts on items with**, set the CEL condition to `item.state == "OPEN" && !item.isDraft`, and instruct the agent to check out `{{ item.headRefName }}`, resolve findings or merge conflicts, run local checks, and push (reporting operator decisions with `[usine:question]`).
5. Under **More settings** in the Flow view drawer, enable **Wait for CI after the agent pushes**, set **Fix loop** to `<project>/act-on-findings`, set **Timeout, minutes** to `30` (`timeout_seconds: 1800`), and keep a finite **Cycle limit** (such as `3`) on both loops.
6. Under **Label changes** for `act-on-findings`, configure **CI passes** (`labels.on_green`) and an outcome for attempts that push no commit:

   ```yaml
   ci:
     fix_loop: widgets/act-on-findings
     timeout_seconds: 1800
   labels:
     on_green:
       add: [ready-for-review]
       remove: [agent-review-findings, ready-to-merge]
     outcomes:
       nothing-to-fix:
         when: You found nothing to fix and pushed no commit.
         add: [ready-for-review]
         remove: [agent-review-findings]
   ```

   usine appends instructions telling the agent to push to the pull request branch and not wait for CI. See [CI-pass labels](/reference/configuration/loops/#ci-pass-labels) and [Outcomes on a loop with a CI policy](/reference/configuration/loops/#outcomes-on-a-loop-with-a-ci-policy).

7. Save and resume both loops, then add `ready-for-review` to a test pull request with passing checks.

## Check the result

When the reviewer reports findings, `act-on-findings` runs. After the developer pushes a commit, the attempt ends and frees its worker slot while the run enters **Waiting for CI**:

- **CI passes**: usine applies `labels.on_green`, returning the pull request to review.
- **CI fails**: usine starts the configured fix loop with failed job names and bounded log excerpts, marking the source run **Handed off** and carrying the recorded `on_green` label changes forward through subsequent fixes.
- **No commit pushed**: no CI wait starts; the agent must start its report with `[usine:outcome nothing-to-fix]` or the run fails in **Needs attention**.

## CI wait behavior

usine reads CI of the pull requests that wait for it every [`settings.ci_poll_interval`](/reference/configuration/settings/#instance-settings) seconds (60 by default), and at once for a repository when GitHub tells usine that it changed. These reads don't depend on the GitHub plugin: CI waits complete while the plugin restarts. When three of the reads every `settings.ci_poll_interval` seconds fail in a row for a repository, **Needs attention** shows **CI of acme/api not read** until one of them succeeds. The reads that a change of the repository starts don't count toward these three, and don't clear the entry.

- **Pushed head verification**: usine verifies that the open pull request's head matches the commit pushed by the attempt. When this check takes longer than 30 seconds or a `git` read fails, usine repeats the check, up to three tries, without running the agent again. Within a try, usine calls GitHub up to three times for each read that fails. If the check still can't read `git` or GitHub, the run fails in **Needs attention** as an infrastructure failure. A newer push supersedes the active wait; merging the pull request ends the wait as passed, and closing it without merging cancels the run.
- **Merge conflicts**: GitHub does not run pull request checks on conflicting branches. When the recorded head has no checks and reports `CONFLICTING`, usine starts the fix loop with instructions to resolve conflicts and push.
- **Timeouts and partial GitHub Actions runs**: If checks do not finish before the timeout, or if GitHub Actions concludes a workflow run as `failure` without any failed or canceled job, or with only a failed gate job that needs jobs left queued, the wait fails in **Needs attention** as an infrastructure failure rather than triggering a developer fix loop. Any other failed job starts the fix loop, even beside queued jobs. If GitHub reports the checks as green while a workflow run on the head failed, usine applies no labels and reads CI again; if the two still disagree at the timeout, the wait fails in **Needs attention**. The entry names the failed run even if another run is still going, and a run that is still going with a failed or canceled job, so you can rerun each one after it finishes. If the pull request is already merged, the wait ends as passed without labels. The diagnostic lists pending or incomplete workflow runs and job durations so you can rerun them or push a new commit.
- **Canceled GitHub Actions runs**: A canceled job isn't a CI failure. GitHub cancels a job when someone or a workflow cancels its run, when the job reaches its `timeout-minutes` limit, or when a newer run in the same concurrency group replaces its run. If no job failed, apart from a gate job that needs a canceled job, usine starts no fix, spends no cycle, and keeps waiting for a rerun until the timeout. When the rerun passes, usine applies `labels.on_green`. Without a rerun, the wait fails in **Needs attention** at the timeout, as for a partial run, but statistics don't count it as an agent failure.
- **Gate jobs**: A gate job reports the results of other jobs. usine treats a run's only failed job as one if the workflow file at the head lists a canceled or unfinished job in its `needs`, directly or through skipped jobs. usine doesn't read why the job failed, so a test job that needs a canceled job also waits for the rerun. If the test fails again without the cancellation, the fix loop starts. Give each job a name that no other job in the workflow can have; if a name matches several definitions, usine treats the failed job as a CI failure.
- **Queued CI fixes**: CI fixes bypass the fix loop's `if` condition and remain eligible as long as the pull request is open at the failed head (or conflicting with no checks). A newer push or passing checks revoke queued fixes automatically; pausing the fix loop keeps them queued until you resume it.
- **Cycle budget resets**: If a loop exhausts its cycle budget, resetting the budget from **Overview** replays blocked CI fixes using the fix loop's current agent, approval, permissions, labels, and CI policy. The next CI read admits the replayed fixes before GitHub polling reads the item again.

### Apply the CI labels after a rerun

When GitHub Actions runs CI only in part, open **Needs attention**. With `operate` access on the project and [Actions write access](/guides/fix-github-access/#optional-access-for-workflow-reruns) on the GitHub App, select **Rerun** beside each affected workflow ID. Wait for GitHub to finish a run before you rerun it. The button repeats every job, including jobs GitHub skipped.

You can also use [`usine rerun-workflow`](/reference/cli/#usine-rerun-workflow) or ask the supervisor to rerun the workflow. Approve the request once or select **Allow always for** the project. Each workflow run can have up to two reruns on its original commit, including reruns started on GitHub.

After GitHub accepts the request, usine watches the recorded head again for the loop's CI timeout. When checks pass and the workflows finish successfully, usine applies the recorded `on_green` label changes and marks the failure resolved.

If you rerun directly on GitHub or the wait times out, select **Apply CI labels** after CI passes. The button is in **Needs attention**, on the run page, and in the run drawer. If a newer commit replaces the head or someone closes the pull request without merging it, mark the failure resolved instead.

## Add a walkthrough loop

A walkthrough loop generates a [balade](https://balade.dev) walkthrough for each pull request that passes review, saves it as a step output rendered on the task page's **Walkthrough** tab, and posts a `usine/walkthrough` check run on the pull request's head.

1. Declare the `needs-walkthrough` label in your project (no board lane is required).
2. In your review loop's `passed` outcome, add `needs-walkthrough` alongside `ready-to-merge`:

   ```yaml
   labels:
     outcomes:
       passed:
         when: You posted the review and it has no blocking finding.
         add: [ready-to-merge, needs-walkthrough]
         remove: [agent-review-findings]
   ```

3. Create a `walkthrough` loop on the **Pull request** stream with agent `developer`, **Read** permissions, `check: usine/walkthrough`, start label `needs-walkthrough`, and this condition (omitting `item.state == "OPEN"` so pull requests merged before the run starts still receive a walkthrough):

   ```cel
   !item.isDraft && item.changedFiles > 0
   ```

4. Configure `labels` so usine removes `needs-walkthrough` at attempt start and records the completion outcome:

   ```yaml
   check: usine/walkthrough
   labels:
     on_start:
       remove: [needs-walkthrough]
     outcomes:
       written:
         when: You wrote the walkthrough output for the head you were given.
   ```

5. In the prompt, instruct the agent to:
   - Exit early if an earlier `usine/walkthrough` check run on `{{ item.headRefOid }}` already concluded with `success` (list all runs with `gh api "repos/{{ repo.name }}/commits/{{ item.headRefOid }}/check-runs?check_name=usine/walkthrough&filter=all"` because the current run's check is in progress).
   - Author the walkthrough with the balade authoring skill stamped at `{{ item.headRefOid }}`, validate it with `balade check --base <base> --head {{ item.headRefOid }}`, and build JSON with `balade build --format json --file-content none --base <base> --head {{ item.headRefOid }}`. With `--file-content none`, the payload holds each changed file's hunks and blob SHAs instead of its content, and the **Walkthrough** tab loads a file from the repository when the reader opens its row.
   - Write `.usine/outputs/walkthrough.json` with `type: "balade.walkthrough"`, `commit: "{{ item.headRefOid }}"`, and `content: { payload, source }` (where `source` is the Markdoc text, allowing recompilation if the payload format changes later).
   - Leave Git history untouched (do not commit or push).

6. Save and resume the loop. Worker images already include the `balade` CLI and its authoring skills.

### Walkthrough check run

usine posts the `usine/walkthrough` check run on the pull request head: **In progress** while an attempt runs, **Success** when a stored output from the loop exists for that head, **Failure** when the run closes without one, and **Cancelled** if you cancel the run. Selecting **Details** on GitHub opens the pull request's task page.

To enforce walkthroughs before merging, require `usine/walkthrough` from the GitHub App in branch protection rules. Check runs posted by usine are excluded from CI waits so they never block or fail CI waits. See [Check run](/reference/configuration/loops/#check-run).
