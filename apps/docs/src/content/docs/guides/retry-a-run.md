---
title: Retry a failed run
description: Retry a failed attempt, optionally changing its task or agent.
---

Start another attempt in an existing failed run after fixing its cause.

## Prerequisites

A failed run and project operator access or a higher role. Inspect its failure and worker preflight before retrying.

## Procedure

1. Open the failed run from **Needs attention** or its task’s run list.
2. Read the attempt outcome. Fix infrastructure, harness, or credential failures before continuing. A question or blocker needs [an operator answer](/guides/answer-an-agent/).
3. Select **Retry** to retain the effective task and agent. To change either, select **Edit and retry**, edit the task or choose a rostered agent, and select **Save and retry**. Selecting the same agent uses its current definition. When the agent's definition changed after the run was created, the run page offers **Retry with current agent**, which keeps the effective task and uses the agent's current definition. Unless the run waits for an answer to a question or blocker, the page leads with it, and **Retry** moves to the menu.
4. If **Cycle budget exhausted** prevents new work on the item, inspect the admitted rounds in **Needs attention** before selecting **Reset cycle budget**.

## Check the result

A new attempt appears in the same run. The event stays unchanged. Edited task and agent definitions apply to all later attempts until another edit. A salvage branch, when available, supplies the prior attempt’s work.

The engine automatically retries infrastructure failures up to three attempts per run; attempts that a provider refused for capacity don't count. A CI wait that times out or ends with partly run CI also records an infrastructure failure, but isn't retried automatically: rerun or fix the CI, then retry the run. When CI didn't finish and a rerun on the same head passes, select **Apply CI labels** in **Needs attention** to apply the wait's completion labels without another attempt; see [Review and fix loops](/guides/review-fix-loops/#apply-the-completion-labels-after-a-rerun). A successful report without an outcome that usine could apply offers the loop's outcomes in **Needs attention** instead; see [Pick a run's outcome](/guides/work-with-runs/#pick-a-runs-outcome). Agent failures, agent configuration failures, internal encoding defects, runaway limits, child-session budget failures, questions, and blockers require operator action. A retry uses the existing run’s cycle-budget reservation.

## A model that the harness doesn't offer

When the agent's harness doesn't offer its model or reasoning effort, the run fails after one attempt with **Agent configuration**. Its **Needs attention** entry names the agent, the harness, the model, and the harness's message, such as the models that the installed Codex CLI offers. While the agent's definition stays unchanged, the loop opens no new run for the item, including for an event that arrived while the failed run ran, and the item's board card says that the run holds it, names the agent to edit, and offers **Retry**. Dismissing the **Needs attention** entry doesn't end the hold.

The fix is either the agent or the worker:

- Edit the agent, then select **Retry with current agent** on the run or on the board card, which offers it in place of **Retry** once the agent changed. An event that waits in the item's queue doesn't need the retry: it opens its run with the edited agent at the next reconcile, and a later sighting of the item opens a run with it too.
- If the worker's harness is older than the model, as when the Codex or Claude Code CLI on the worker doesn't list it yet, update the harness on the worker, then select **Retry** on the run or on the held item's board card, with the agent unchanged.

**Mark resolved** also ends the hold, and the loop's next event on the item opens a run.

OpenCode reports a missing gateway slot, a provider that the worker's credential route doesn't reach, or a model that it lists but turned off as a credential failure, not as **Agent configuration**: the engine retries the attempt, and the fix is the worker's credential or gateway. See [OpenCode children](/reference/configuration/agents/#opencode-children).

If the parent task cannot be confirmed stopped, its checkout and worker slot remain reserved. Wait for reconciliation or restore access to the worker; starting duplicate work does not release that slot.

## A run that waits for its provider

A provider capacity refusal, such as a subscription usage limit, never fails a run. A Claude Code child that starts billing usage credits after its plan's usage limit ends with a capacity refusal too, unless [`settings.allow_usage_credits`](/reference/configuration/settings/#usage-credits) allows usage credits. The run shows **Provider at capacity** with the provider's message and the time of its next try. It waits until the reset time when the harness reports one. Otherwise it waits 5, 15, and 30 minutes, then 60 minutes between tries, with no limit on the total wait.

The refusal marks the capacity group of the attempt: its harness and model, and the holder of the credential that the harness used. For a worker behind a gateway whose `llm_providers` lists the harness's provider, the gateway holds the credential, so all workers behind that gateway share the group. Otherwise, the worker holds it, with its own login or its provisioner's API key. Runs that need the same group wait without starting an attempt and without holding a worker slot. At each next try, one attempt tests the group. Each group backs off after its own refusals. A run waits for the group of its latest refusal, or for the group of the worker slot it gets next when that group is at capacity too. When the provider answers that attempt, or the attempt ends without a refusal, the other runs start. A notice that the harness writes itself, such as Claude Code's usage-limit message, isn't an answer. Runs on another harness or model, or with a credential that another worker or gateway holds, keep running.

**Needs attention** shows one entry for each capacity group at capacity, with its worker or gateway, the time it started refusing, the next try, and the number of waiting runs. Each waiting run shows the next try of its group, including a run that has no attempt yet. While another run's attempt tests the group, a waiting run shows that its next try comes after that test. Select **Retry** on a waiting run to start its next attempt now; that attempt tests the group. Select **Cancel run** to stop waiting.
