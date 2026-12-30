---
title: Retry a failed run
description: Retry a failed attempt, optionally changing its task or agent.
---

Start another attempt in a failed run after fixing its underlying cause.

## Prerequisites

- A failed run
- Project operator access or a higher role

Retry uses the run's saved [item access](/reference/configuration/loops/#item-access). Wait for any other run of this loop on the item to close. An exclusive retry also waits for every other loop to finish. A shared retry can run alongside other shared loops. If usine refuses a retry, the message identifies the blocking run and its loop.

Inspect the failure message and worker preflight before retrying.

## Procedure

1. Open the failed run from **Needs attention** or under **History** on the task page.
2. Review the attempt outcome and fix any infrastructure, harness, or credential error first. (For an agent question or blocker, see [Answer an agent question or blocker](/guides/answer-an-agent/).)
3. Choose how to retry:
   - **Retry**: runs another attempt with the existing prompt and agent definition. Hover over the button to see the harness and model that it uses. The run's entry in **Needs attention** also has this button.
   - **Retry with current agent** (shown when the agent definition changed after the run opened): keeps the prompt and uses the agent's current saved definition. If an earlier edit changed the run's agent, usine refuses this retry when either agent is limited to some workers.
   - **Edit and retry**: lets you modify the prompt or select another agent before selecting **Save and retry**. In the run drawer, it is in the **More actions** menu (`⋯`). You can't change the agent if either agent is limited to some workers (see [Worker targeting](/reference/configuration/loops/#worker-targeting)).
4. If **Cycle budget exhausted** blocks new work on the item, inspect the completed rounds in **Needs attention** and select **Reset cycle budget**. For a pull request, the entry also shows:
   - The added and removed lines at the first run of the cycle and now, such as `+412 −30 → +1,303 −116`. usine records the size when each run opens, so the sizes appear once the first run of a cycle has one.
   - How many times the added lines grew, such as `3.2×`, if they grew by more than half.
   - **Latest review**, a link to the newest review on GitHub.

## Check the result

Confirm that a new attempt starts inside the same run while keeping the original trigger event intact. Edited prompts and agents apply to all subsequent attempts in that run, and any salvage branch from the prior attempt supplies its work.

The engine retries infrastructure failures automatically up to three attempts per run (provider capacity refusals, and attempts that a restart of usine ended before their agent started, do not count toward this limit). If the attempt reports issues and infrastructure fails while collecting results, usine skips the automatic retry. Check the issue numbers in the failure message on GitHub before retrying.

If a loop requires CI and the agent's session ends without its branch on GitHub, the attempt fails with **The agent session ended without pushing its branch.** usine saves the work to a salvage branch and retries the attempt once in the run. The retry starts from the salvage branch if usine could push it. usine skips this retry if the attempt reported issues or the run has no automatic attempts left. A run that a pull request started isn't affected while the agent's checkout is still at the commit that the run started from: the report's [outcome](/guides/work-with-runs/#pick-an-outcome) decides that run. When the worker's kernel killed a process of the attempt for memory, the message also names the process and the container's memory limit. If the retry ends the same way, inspect the transcript and raise the worker's [memory limit](/reference/configuration/workers/) if the message names one before you select **Retry**.

After an attempt finishes, usine verifies its pull request. If the verification times out or a `git` read fails, usine repeats the verification, up to three tries. Within a try, usine calls GitHub up to three times for each read that fails. If the verification still fails, usine skips the automatic retry, because the agent's work is finished. The failed attempt keeps its report, and the failure message gives the reason of the last try. A retry runs the agent again. Check the report and the pull request on GitHub before retrying.

CI timeouts, partial CI runs, agent failures, agent configuration failures, runaway limits, child-session budget failures, questions, and blockers require operator action. For incomplete CI, select **Rerun** in **Needs attention** to repeat the workflow and apply the labels automatically when checks pass (see [Apply the CI labels after a rerun](/guides/review-fix-loops/#apply-the-ci-labels-after-a-rerun)). When a successful report omits a declared outcome, select the outcome directly (see [Pick an outcome](/guides/work-with-runs/#pick-an-outcome)).

## Unsupported models

If a harness does not offer an agent's configured model, the run fails after one attempt with **Agent configuration**. While the agent definition stays unchanged, the loop suppresses new runs on that item and the board card links to the agent to fix. If a harness refuses the agent's reasoning effort, the attempt fails with the harness's own message, as for any other error of the harness.

Resolve the failure by either:

- Editing the agent and selecting **Retry with current agent** on the run or board card (queued events automatically adopt the updated agent on the next reconcile), or
- Updating the harness CLI on the worker if it predates the model, then selecting **Retry**.

Selecting **Mark resolved** also clears the suppression so the next event can open a run. OpenCode reports missing gateway slots or disabled models as credential failures rather than **Agent configuration**; see [OpenCode children](/reference/configuration/agents/#opencode-children).

If an active attempt cannot be confirmed stopped, its checkout and worker slot remain reserved until worker connectivity returns and reconciliation finishes.

## Provider capacity waits

A provider capacity refusal (such as a subscription rate limit, or Claude Code switching to usage credits when [`settings.allow_usage_credits`](/reference/configuration/settings/#usage-credits) is disabled) pauses the run with **Provider at capacity** instead of failing it. The run waits until the provider's reported reset time, or backs off after 5, 15, 30, and then every 60 minutes.

Refusals apply per **capacity group**: the harness, model, and credential source (the gateway when it holds the credential of the model's provider, or the individual worker otherwise). Other runs needing the same group wait without occupying worker slots while one probe attempt tests the group at each retry window; once a probe succeeds, waiting runs resume. The probe is the first waiting run that gets a worker slot, so a run whose [target workers](/reference/configuration/loops/#worker-targeting) are busy or paused doesn't hold up the others. Runs using a different harness, model, or credential source continue unaffected.

**Needs attention** lists one entry per capacity group with its waiting run count and next retry time. Select **Retry** on any waiting run to test the group immediately, or **Cancel run** to stop waiting.
