---
title: Connect review and fix loops
description: Route pull requests between review and fixes, with CI completion handled by usine.
---

Connect a review loop and a fix loop using GitHub labels, and let usine wait for CI after fixes.

## Prerequisites

Instance admin access, a project, `reviewer` and `developer` agents, repository CI, and the project's declared labels `ready-for-review`, `agent-review-findings`, and `ready-to-merge`. The App needs **Actions: read-only** for failed job logs and for workflow runs on private repositories. usine doesn't rerun workflows, so the App doesn't need **Actions: read and write**. **Commit statuses: read-only** is optional; without it, usine tells CI that ran only in part from red CI by the check runs alone.

## Procedure

1. Create a `review-pr` loop for the project with stream `pr`, agent `reviewer`, and permissions `read`. Use this condition:

   ```cel
   item.state == "OPEN" && !item.isDraft &&
   item.labels.nodes.exists(label, label.name == "ready-for-review")
   ```

2. In the review task, require the agent to fetch and verify `{{ item.headRefOid }}`, review that commit, and check the live head again before posting, with a `COMMENT` review. Declare the review's outcomes in the loop's `labels`, so that usine moves the labels and the agent picks the outcome:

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
         when: The pull request's head moved past the commit you were asked to review.
         add: [ready-for-review]
   ```

   usine adds one line per outcome to the task, with its marker and `when` text. The agent starts its final report with the marker, such as `[usine:outcome findings]`, and usine applies that outcome's labels when the run succeeds. A report without a declared outcome fails the run in **Needs attention**, where you pick the outcome by hand. See [Outcomes](/reference/configuration/loops/#outcomes).

   The App identity is shared, so an agent review does not provide an independent GitHub approval. Require the reviewer to report merge conflicts as findings and leave resolution to a writer.

3. Create an `act-on-findings` loop with stream `pr`, agent `developer`, and permissions `write`. Its condition selects open, non-draft pull requests labeled `agent-review-findings`. Require its task to check out `{{ item.headRefName }}`, fix each finding, check live mergeability, merge the base branch if needed, run local checks, and push. A conflict requiring an operator decision becomes `[usine:question]` on the pull request.
4. Set the fix loop's CI policy to `fix_loop` equal to `widgets/act-on-findings` and `timeout_seconds` equal to `1800`, using your project ID. Use **Edit as text** for fields unavailable in the form; [Import and export format](/reference/configuration/import-export/#loop-markdown) describes the editor syntax. Keep a finite `max_cycles`, such as `3`, on both loops.
5. Declare the labels that usine changes when CI passes in the fix loop's `labels.on_green`, and an outcome for an attempt that finds nothing to fix:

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

   The fix loop is a pull request loop, so `add` and `remove` change the pull request. usine adds instructions to the task that tell the agent to push to the pull request's branch and not to wait for CI, and the agent ends with an ordinary report. See [Labels when CI passes](/reference/configuration/loops/#labels-when-ci-passes).

6. Save and resume both loops. Add `ready-for-review` to a test pull request with passing checks.

A fix attempt that pushes a commit starts a CI wait on the new head, and `on_green` applies when CI passes. A fix attempt that pushes no commit starts no CI wait, because CI already ran on that head: its report must start with `[usine:outcome nothing-to-fix]`, or the run fails in **Needs attention** with a message that says the attempt pushed no commit. So a fix loop that fixed nothing can't send the pull request back to review by itself. See [Outcomes on a loop with a CI policy](/reference/configuration/loops/#outcomes-on-a-loop-with-a-ci-policy).

## Check the result

A finding starts the fix loop. After its push, the agent session ends and frees its worker slot while the run shows **Waiting for CI**. Green checks on the recorded head apply the labels of `on_green` and start review again. Failed checks start the configured fix loop with bounded evidence; the label changes that the wait recorded continue through subsequent fixes.

For failed GitHub Actions checks, the fix attempt receives the failed job names and a bounded excerpt of failed-step logs. If the run archive is unavailable while other jobs are running, usine reads the completed job's log. If those logs are unavailable, it uses the check output.

## CI outcomes

usine reads the pull request and the pushed head from the checkout: the open pull request from the run's repository whose source branch on origin points at the checkout's HEAD, so a delayed pull request API update does not reject a valid push. usine looks up the branch's pull request among the open pull requests of the run's repository. When only pull request refs point at the head, usine reads those pull requests by number and keeps those whose head repository has the run's repository ID, so a repository that was renamed still matches. When the PR head lags behind its branch, CI remains pending until the PR catches up; checks on the older head cannot complete the wait. The wait applies the label changes of the loop's `labels.on_green` when CI passes. When the wait lacks them, because the loop wasn't configured when the attempt ended or an earlier version recorded the wait, green CI applies the changes that the wait recorded and fails the run in **Needs attention**, so that you apply the loop's labels. An unchanged detached checkout from a branch or tag revision fails as an agent failure, so CI cannot complete the attempt through an unrelated pull request. For a changed detached checkout or a fixed commit revision, usine queries branches on origin that point at the checkout's head. If only pull request refs point at that head, usine reads those pull requests by number and keeps the open ones whose head on GitHub is the checkout's head. When one candidate can't be read, usine uses the open pull requests of the others. If verification fails, the attempt fails with the reason in its message. No open pull request at the pushed head, a pull request from another repository, and a branch that isn't at the pushed head are agent failures. A GitHub read that still fails or returns invalid output after two retries, a failed `git` read, and verification that takes longer than 10 seconds are retryable infrastructure failures. The stored policy determines the timeout and fix loop. A newer push cancels the old wait. When a person merges or closes the pull request before CI passes, the wait ends at once with no label changes and no fix, and the run isn't an agent failure. A merged pull request ends the wait as passed. A pull request closed without a merge cancels the run, which isn't retried and counts as canceled in statistics. Reopening the pull request doesn't restart the wait; the loop's trigger starts a new run. If CI on a merged pull request's head is green when usine sees it, for example because the operator merged it between two polls, the wait passes and applies its label changes, if any. A newer push to a closed pull request's branch cancels the wait as superseded. Restarts resume stored CI waits without an agent.

Missing checks remain pending until the deadline. A timeout appears in **Needs attention** as an infrastructure failure. At the deadline, usine first reads the latest run of each workflow on the recorded head. When GitHub Actions left a workflow run `queued` or `in_progress`, such as during an Actions stall that keeps new runs queued with no jobs, the message says that Actions didn't finish the run and names each run with its status, ID, and link. It gives the two ways out: push a commit to start new runs, or rerun the named runs once GitHub allows it. In either case, the message lists pending job names and elapsed running times when GitHub provides them, so you can tell a stalled run from a slow or hung job. Running jobs come first; the diagnostic lists up to ten jobs and states how many more are pending. When no check run is pending, it lists pending legacy commit statuses instead. With **Actions: read-only** access, the diagnostic also includes each running job's duration in the last successful run of the same workflow and event. A slow or rate-limited duration lookup omits the remaining durations and keeps the job list. The timeout leaves the labels unchanged, isn't retried automatically, and requires operator attention. When the recorded head has no checks and GitHub reports `CONFLICTING`, usine starts the configured fix loop with instructions to merge the base branch, resolve conflicts, run local checks, and push. The fix inherits the wait's label changes. Mergeability `UNKNOWN` continues waiting. When a CI wait fails its run, the run page and run drawer show the agent's report under **Final report**, after the failure.

Before it applies the wait's label changes or starts a fix, usine reads the latest run of each workflow on the recorded head. GitHub Actions sometimes creates only some of a run's jobs, or leaves some jobs queued, and still concludes the run `failure`. A run that ended this way didn't run CI in full, and its wait ends in **Needs attention** as an infrastructure failure in either of these cases:

- The run concluded `failure` or `cancelled` with no failed job.
- The run's only failed job failed while other jobs of the run were still queued. This covers a gate job, such as a job that `needs` the others and checks their results, which fails because the jobs it needs never ran.

The message names each workflow run with its ID and link, and the failed job with the jobs that didn't finish. usine applies no label changes and starts no fix, because a developer can't repair an Actions scheduling failure. Rerun the named workflow runs once GitHub allows it, for example with `gh run rerun <id>`, or push a commit to start new ones. While a run is still going, a lone failed job beside queued jobs keeps the wait pending, because the queued jobs can still start; if they're still queued at the CI deadline, the wait ends the same way. Any other failed job or failed commit status on the same head starts the configured fix loop right away, even while other workflow runs on the head are still running. usine matches the failed job by its Actions job ID, so a failed job with the same name in another workflow run still starts the fix loop. A failed job from an earlier attempt of a workflow run that is running again, such as a rerun that hasn't created that job yet, keeps the wait pending. A job that fails while usine reads CI also keeps the wait pending until the next poll, which decides with the job's final state. Without a failed job, a workflow run that hasn't concluded keeps the wait pending, even when its last job already finished and the checks read green, and the CI deadline still applies. This holds even beside a run that already concluded without running in full, because the run that is still going can fail with a job that the fix loop can address. For the same reason, before the CI deadline, a check outside the concluded runs that is still pending, such as a commit status or a check from another app, keeps the wait pending. At the CI deadline beside a run that ran only in part, the message names every workflow run that didn't run or finish in full, each with its conclusion or status. It also lists the pending jobs while a run is still going or checks are still pending, such as a commit status or a check from another app. When GitHub refuses the workflow-run read, usine uses the check state alone. When GitHub refuses the commit-status read, such as when the App lacks **Commit statuses: read-only**, usine decides from the check runs alone: a pending check run outside the concluded runs still keeps the wait pending, and commit statuses don't.

### Apply the CI labels after a rerun

A run whose CI wait ended because CI on its head didn't finish keeps the wait's label changes. This covers a timeout with a workflow run that hadn't concluded and CI that ran only in part. The run's entry in **Needs attention** offers **Apply CI labels**. After you rerun the workflow runs and CI on the same head passes, select it. usine checks that the pull request is still at the recorded head, that its checks read green, and that every workflow run on that head concluded in full. When GitHub refuses the workflow-run read, usine uses the check state alone, as during the wait. It then applies the label changes that the wait recorded when it started, and marks the failure resolved. When the wait lacks a loop's `labels.on_green` changes, because that loop wasn't configured when its attempt ended or an earlier version of usine recorded the wait, usine can't apply them: it applies the recorded changes, marks the failure resolved, and logs a warning that names the loop and the reason. Apply that loop's labels by hand. While CI on the head hasn't passed, usine applies no labels and the entry shows why. After a push to the pull request, the recorded head can't pass anymore; the loops' triggers handle the new head, so mark the failure resolved instead. A pull request closed without a merge gets no label changes, as when it closes during the wait; mark the failure resolved instead. Members with operate access can apply the labels, and the operator API exposes the action as `POST /api/runs/{runId}/apply-ci-labels`.

Attempt tokens don't grant Actions write access, so agents can't rerun workflows. A task that finds missing or canceled CI jobs records the run IDs on the pull request as a blocker for the operator instead of attempting a rerun.

### Fix runs

The fix loop must be active, use the pull request stream, and select the repository. The approval requirement and cycle budget that apply are the ones in place when the fix run opens. Accepted CI fixes close their source run as **Handed off** and link to the fix run.

A queued CI fix remains eligible while the pull request is open at the recorded head and has failed checks or a merge conflict with no checks. Mergeability `UNKNOWN` with no checks also keeps it eligible. A GitHub read error or a five-second recheck timeout keeps the fix queued, and the next reconciliation, within three minutes, rechecks it.

### After a cycle budget reset

An exhausted cycle budget requires an operator reset in the overview. When the reset replays blocked CI fixes, a notice reports how many. The next poll admits a replayed fix when the recheck of its head and CI allows it, even when the previous run removed `agent-review-findings`.

The fix keeps its prompt, failure diagnostics, and inherited label changes across restarts. When its run opens, it takes these settings from the fix loop's current configuration:

- The approval requirement. Setting `approval: required` before the reset makes the fix wait for approval.
- The agent and its models.
- Permissions and label changes.
- The CI policy, which also sets the generated CI instructions at the end of the task.
- `max_cycles`.

Approval expressions evaluate the payload saved with the CI fix event, not the pull request's current state.

The failed source run stays in **Needs attention**. It links to the newest admitted fix run that hasn't been canceled or revoked, and says whether that run continues the work, finished it, handed it to another fix run, or failed too. A dismissed failure stays dismissed when its fix run opens or changes state.

### Trigger changes and queued fixes

CI fixes bypass the fix loop's `if:` expression. On an open pull request, a trigger mismatch preserves queued CI fixes, and runs that haven't started an attempt, only for the same head with failed checks, or with no checks and mergeability `CONFLICTING` or `UNKNOWN`. Removing a trigger label, converting the pull request to draft, or adding a label excluded by `if:` doesn't stop these fixes. On that poll, a newer push or checks that stop failing revoke them. When `if:` rejects a closed or merged pull request, polling revokes all its queued events and unstarted runs. A missing pull request revokes both too. Started attempts continue.

Open cycle-budget asks and operator suppressions keep queued CI fixes waiting until they are cleared. A trigger mismatch clears the loop's suppression, including one caused by an unanswered operator question, so a later reconciliation can admit the saved fix. To keep queued fixes waiting regardless of labels or `if:` changes, pause the fix loop. Resuming the loop rechecks them right away.

When a CI fix and a trigger match wait for the same loop and pull request, events are rechecked from newest to oldest:

- A CI fix that doesn't match is revoked on its own before the next event is rechecked.
- A trigger mismatch revokes the queued trigger matches together and preserves CI fixes for their own rechecks.
- The first matching event opens the next run and supersedes older events.
- A missing pull request revokes the entire queued group.

Loops without a CI policy require their agents to wait for checks before they report.

GitHub does not run pull request workflows on conflicting branches. Writer tasks must resolve the conflict and push a checked tree. A clean agent review leaves any required independent approval and merge to you.

## Add a walkthrough loop

A walkthrough loop writes a [balade](https://balade.dev) walkthrough of each pull request that passes review, stores it as a step output, and reports it in a `usine/walkthrough` check run on the pull request's head.

1. Declare the label `needs-walkthrough` in the project. No board lane maps to it.
2. In the review loop's `passed` outcome, add `needs-walkthrough` beside `ready-to-merge`:

   ```yaml
   labels:
     outcomes:
       passed:
         when: You posted the review and it has no blocking finding.
         add: [ready-to-merge, needs-walkthrough]
         remove: [agent-review-findings]
   ```

3. Create a `walkthrough` loop with stream `pr`, agent `developer`, permissions `read`, and `check: usine/walkthrough`. Use this condition:

   ```cel
   !item.isDraft && item.changedFiles > 0 &&
   item.labels.nodes.exists(label, label.name == "needs-walkthrough")
   ```

   The condition doesn't require an open pull request, so a pull request merged before the run starts still gets its walkthrough.

4. Declare the loop's label changes and its outcome. The prompt changes no label:

   ```yaml
   check: usine/walkthrough
   labels:
     on_start:
       remove: [needs-walkthrough]
     outcomes:
       written:
         when: You wrote the walkthrough output for the head you were given.
   ```

5. In the task, require the agent to do the following:
   - Stop if an earlier `usine/walkthrough` check run on `{{ item.headRefOid }}` concluded with success. This run's own check run is the latest one and is in progress, so list them all: `gh api "repos/{{ repo.name }}/commits/{{ item.headRefOid }}/check-runs?check_name=usine/walkthrough&filter=all"`.
   - Author the walkthrough with the balade authoring skill, stamped at `{{ item.headRefOid }}`.
   - Pass `balade check --base <base> --head {{ item.headRefOid }}`.
   - Export the payload with `balade build --format json --base <base> --head {{ item.headRefOid }}`.
   - Write `.usine/outputs/walkthrough.json` with `type: balade.walkthrough`, `commit: {{ item.headRefOid }}`, and `content: { payload, source }`, where `source` is the walkthrough's Markdoc text.
   - Don't commit or push.

6. Save and resume the loop.

The worker images include the balade CLI and its authoring skills, so the agent needs no install step.

The output holds both the payload and the source. The Markdoc source refers to files and lines, and balade resolves them from git at the pinned commit, so the worker compiles the payload in its checkout; usine doesn't compile walkthroughs when it reads them. The source lets you compile the walkthrough again after a change of the payload format.

### The check run

usine posts the `usine/walkthrough` check run on the head in the run's trigger payload: **In progress** while the attempt runs, **Success** when that head has a stored output of the walkthrough loop, from this run or an earlier one, **Failure** when the run ends without one, and **Cancelled** when you cancel the run. The check run's **Details** link opens the pull request's task page. See [Check run](/reference/configuration/loops/#check-run).

To make the walkthrough a merge gate, require `usine/walkthrough` in the base branch's protection rules, with the App as the expected source. After a push to a reviewed pull request, the next passed review adds `needs-walkthrough` again, or a member adds it. The check run of usine never holds or fails a CI wait.

