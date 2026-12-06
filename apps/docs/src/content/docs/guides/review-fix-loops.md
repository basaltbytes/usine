---
title: Connect review and fix loops
description: Route pull requests between review and fixes, with CI completion handled by usine.
---

Connect a review loop and a fix loop using declared project labels, and let usine wait for CI after fixes.

## Prerequisites

- Project maintainer or instance admin access
- A project with `reviewer` and `developer` agents, repository CI, and the declared labels `ready-for-review`, `agent-review-findings`, and `ready-to-merge`
- GitHub App permission **Actions: read-only** for failed job logs and private workflow runs (**Actions: read and write** is not required because usine never reruns workflows); **Commit statuses: read-only** is optional for distinguishing partial CI from failed checks

## Procedure

1. Open **Loops** under your project and create a `review-pr` loop on the **Pull requests** stream using agent `reviewer` and **Read** permissions. Add `ready-for-review` under **Starts on items with** and set the CEL condition to:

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

4. Create an `act-on-findings` loop on the **Pull requests** stream with agent `developer` and **Write** permissions. Add `agent-review-findings` under **Starts on items with**, set the CEL condition to `item.state == "OPEN" && !item.isDraft`, and instruct the agent to check out `{{ item.headRefName }}`, resolve findings or merge conflicts, run local checks, and push (reporting operator decisions with `[usine:question]`).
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

- **Pushed head verification**: usine verifies that the open pull request's head matches the commit pushed by the attempt. A newer push supersedes the active wait; merging the pull request ends the wait as passed, and closing it without merging cancels the run.
- **Merge conflicts**: GitHub does not run pull request checks on conflicting branches. When the recorded head has no checks and reports `CONFLICTING`, usine starts the fix loop with instructions to resolve conflicts and push.
- **Timeouts and partial GitHub Actions runs**: If checks do not finish before the timeout, or if GitHub Actions concludes a workflow run as `failure` or `cancelled` while leaving jobs queued or without any failed job, the wait fails in **Needs attention** as an infrastructure failure rather than triggering a developer fix loop. The diagnostic lists pending or incomplete workflow runs and job durations so you can rerun them or push a new commit.
- **Queued CI fixes**: CI fixes bypass the fix loop's `if` condition and remain eligible as long as the pull request is open at the failed head (or conflicting with no checks). A newer push or passing checks revoke queued fixes automatically; pausing the fix loop keeps them queued until you resume it.
- **Cycle budget resets**: If a loop exhausts its cycle budget, resetting the budget from **Overview** replays blocked CI fixes using the fix loop's current agent, approval, permissions, labels, and CI policy.

### Apply the CI labels after a rerun

When a CI wait fails because GitHub Actions timed out or ran only in part, the run keeps its recorded `on_green` label changes and offers **Apply CI labels** in **Needs attention**. After you rerun the incomplete workflow runs on GitHub and checks pass on the same head, select **Apply CI labels** (requires operate access). usine verifies that the pull request is still at the recorded head with passing checks, applies the recorded label changes, and marks the failure resolved. If a newer commit was pushed or the pull request was closed, mark the failure resolved instead.

Attempt tokens omit Actions write access, so agents cannot rerun workflows; instruct agents to report missing or canceled CI jobs as a blocker for an operator.
