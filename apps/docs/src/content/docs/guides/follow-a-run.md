---
title: Follow a run
description: Inspect a task's result, lane-grouped run history, run drawer tabs, and full attempt transcript.
---

Follow work on an issue or pull request from the task page, the run drawer, and the full run page.

## Prerequisites

- A signed-in browser session with project viewer access or a higher role

## Procedure

1. Open **Overview** and select a running attempt, recent run, or **Needs attention** entry, or open a project's **Board** or **All tasks** and select a task.
2. On the **Task page**, review the task tabs:
   - **Walkthrough** (default opening tab when a run has stored a `balade.walkthrough` step output): renders the pull request's newest walkthrough (including its files and diffs), loads a file from the repository when you open the row of a file whose content the walkthrough leaves out, lets you select earlier walkthroughs, and saves your reviewed sections and files per member (see [Step outputs](/reference/operator-api/#step-outputs)).
   - **Result** (default when no walkthrough exists): shows the newest pull request description (with CI check status, review status, and merge conflict indicator), or the issue description if no pull request exists yet, followed by any other stored step outputs under **Outputs** (with **Download JSON**) and **History**.
   - **Files** (shown when at least one pull request exists, unless replaced by a current-head **Walkthrough** on a single-PR task): shows the pull request links and diff viewer, with a **Compare** selector for the whole pull request or an individual attempt commit.
   - **Issue #\<number\>** (shown when a task links both an issue and a pull request): shows the full issue description, then the comments that usine stores, in order, each with its author and time. A review comment names its file. A link to GitHub counts the comments that the tab leaves out.
3. Under **History**, runs appear newest first, grouped by the board lane they were triggered from, with a pass count when a task returns to a lane (such as `Review · 2nd pass`). Each row shows:
   - The run's outcome mark (a green dot for a completed run without a named outcome, a red cross for a failed run, or a named outcome or active state label)
   - The loop name, harness mark, agent, model, and effort
   - The first paragraph of the result (with **Details** to expand more), links to commits, comments, and reviews created by the run, and contextual actions
4. Select any run row to open the **run drawer** beside the page (with a shareable `?run=<id>` URL). The drawer has four tabs:
   - **Result**: final report, CI-passed summary, or live status and failure details
   - **Transcript**: full attempt conversation with **Load earlier** pagination. Markdown renders as the agent responds. Expand a tool summary, then a call to see its input and output. **Raw details** shows the recorded payloads. If the repository's own configuration wasn't loaded, the attempt starts with a line that says why. See [Repository trust](/reference/configuration/settings/#repository-trust).
   - **Prompt**: rendered Markdown prompt sent to the agent
   - **Trigger**: matched item summary, whether an approval was required and its condition, each label with who set it, and collapsible **Raw details** JSON payload

   While an agent works, **Transcript** has a box to [message, pause, or resume it](/guides/message-an-agent/). If the supervisor is ready and you have operate access, the bottom of the drawer also includes a **Message the supervisor about this run** box.
5. Select **Open run page** at the top right of the drawer for the full run workspace, which adds the attempt-by-attempt **Outline** (**Prompt**, **Trigger**, and each attempt's sessions and checkpoints), error navigation, token breakdown popover, and live session controls.
6. In an attempt's details, expand **Prompt received by** to inspect the exact initial prompt sent to a child session, or select the token count in the header to view per-pool and per-session token usage and estimated cost.

## Check the result

Confirm that live transcripts follow new activity automatically until you scroll up or inspect a tool call; scroll to the bottom or select **Jump to latest** to resume following. Schedule runs appear under **Runs without a card** on the project board. In multi-repository projects, use the **Repository** filter on the task page to filter by repository.

## Issues opened by the agent

The run page links to each GitHub issue the agent opened and reported. The issue's task includes that run, even when no other loop has run on the issue, and links to its source item.

The agent reports each issue on its own line, for example `[usine:issue 7]`. If the loop requires an outcome marker, that marker comes first. usine ignores examples in fenced code blocks and repeated numbers. It checks only the issues the agent names in a successful report.

If an attempt reports the wrong number, a retry of the same run can report the correct number for the issue it already opened. usine verifies that the attempt's GitHub account created the issue in the work repository during any attempt of that run. It rejects issues created between attempts or while the same agent was working on the same item in another run.

A malformed line or failed check fails the attempt and records none of the reported issues. If GitHub is unavailable during verification, usine lists the reported numbers and waits for you to retry.

If a Git or GitHub read fails while collecting results after verification, **Needs attention** shows an infrastructure failure. The failure message lists the reported issues. Check those numbers on GitHub before retrying to avoid opening duplicates.

## Run states

| State | Meaning |
| --- | --- |
| Pending | The run opened and is waiting for admission. |
| Waiting | Operator approval is required before execution. |
| Queued | The run is approved and waiting for a worker slot. |
| Running | An attempt is active or starting. |
| Waiting for CI | The agent session ended and checks on the pushed head are pending. |
| Succeeded | The run completed and its result is stored. |
| Handed off | A CI failure was handed to a linked fix run. |
| Failed | The run requires an operator response. |
| Canceled | The run was canceled, superseded, or revoked. |

## Diagnostics during a run

- **Usage and cost**: Usage counts output and uncached input tokens reported by harnesses. Subscription prices are estimates; Codex sessions are priced using OpenAI's standard and long-context (>272K input tokens) rates. See [Read instance statistics](/guides/read-statistics/) for aggregates.
- **Background work**: Harnesses that report background work (such as Claude Code running a test suite or CI watch after answering) show **Background work** and **No background work** notes in the transcript. Sessions remain live while background work runs, up to [`settings.max_background_wait_minutes`](/reference/configuration/settings/#background-work).
- **Tokens**: usine replaces the attempt's GitHub token with `[REDACTED]` in the transcript and the result, so a token that a command printed isn't stored.
- **Reconnecting after a restart**: When usine restarts and can't reach an attempt's worker, the worker's provider, or GitHub, the run, its card, and the overview of the desktop app show that usine is reconnecting, with the last error. usine tries again until it succeeds, you [cancel](/guides/cancel-a-run/) the run, or [`settings.max_reattach_minutes`](/reference/configuration/settings/#reattachment-after-a-restart) passes. The attempt keeps its worker slot meanwhile.
- **Connectivity warnings**: Warnings in the transcript report a silent worker or unreachable model provider without immediately canceling the attempt. Check the worker and provider before [canceling](/guides/cancel-a-run/) or [messaging the agent](/guides/message-an-agent/).
- **GitHub polling issues**: Transient GitHub HTTP 5xx errors retry automatically; three consecutive failed repository poll cycles add a diagnostic entry to **Needs attention** with the failing operation. With a [personal identity](/guides/use-your-github-login/#token-problems-while-usine-runs), polls that fail because usine can't use your token show as one **GitHub token unavailable** entry for every repository.
- **Source failures**: A failure of GitHub polling, of a schedule, of the CI reads of the pull requests that wait for CI, or of a loop that can't evaluate an item shows in **Needs attention** under **Source failed**, such as **Polling acme/api failed**, **CI of acme/api not read**, **nightly: tick failed in acme/api**, or **nightly: schedule not computed**. When the CI reconcile itself fails unexpectedly, instance admins see **CI reconcile failed** until a later reconcile of every repository completes; usine keeps reconciling meanwhile. Before usine opens a queued run, it reads the item again from its source; when the source doesn't answer within five seconds, the run opens with its loop's settings and instance admins see **Plugin github: current failed** until the source answers again. Its icon and colour give the severity that the source reported: information, warning, or error. The entry has a button for each fix that the source offers, such as the link that authorizes a token for SAML single sign-on, and **Details** shows its whole sentence. When one failure explains others, for example a credential that every read used, you see that entry alone, shown or dismissed, and the others appear if it clears first. Failures whose causes name each other explain nothing, so you see all of them.
- **Other entries**: An entry of **Needs attention** that has no layout of its own, such as **Webhook endpoint silent** or **Provider at capacity**, shows its sentence on one line as plain text. Select **Explanation** in the entry's menu to read its whole notice: the icon and colour of its severity (information, warning, or error), its title, its sentence with its formatting and links, and its buttons. Text in a sentence that looks like HTML shows as it is written.
- **Container memory kills**: If subprocesses hit a container memory limit, a warning below the attempt outcome lists the killed process count, container memory limit, and up to 20 kernel task names (when the worker can read host kernel logs).
