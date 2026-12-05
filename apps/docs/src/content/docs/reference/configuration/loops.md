---
title: Loops
description: Stored loop fields, triggers, selectors, tasks, approval, label changes, and queue priority.
---

Manage loops in a project's **Loops** page or edit an existing loop with `usine config edit loop widgets/start-dev`. A loop belongs to a project and uses an agent from the instance. Its identity is `project/loop`; short names work only when unambiguous. New loops start paused. Review **Preview** before selecting **Resume**.

## Loop

The names below identify fields in the text editor. The form provides controls for the same settings. See [Import and export format](/reference/configuration/import-export/) for serialization.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| name | kebab-case name | required | Unique name within the project. |
| `trigger` | trigger | required | Stream and selection condition that start runs. |
| `agent` | agent name | required | Existing agent used for the run. |
| task | non-blank Markdown | required | Task template rendered when the trigger matches. |
| `selector` | selector | all project repositories | Repositories in the project that the loop applies to. |
| `approval` | `none`, `required`, or boolean CEL expression | `none` | Whether a new run waits for an operator approval. |
| `step` | non-empty string | `run` | Name of the run's single step, included in attempt IDs and logs. |
| `max_cycles` | integer ≥ 1 | `3` | Runs this loop can open on one item between operator resets. |
| `permissions` | `write` or `read` | `write` | Repository content access of each attempt's GitHub token. |
| `priority` | integer or integer CEL expression | `0` | Queue priority, with higher values first. |
| `labels` | label changes | omitted | Labels that usine changes on the item when an attempt starts, when it ends with a question or a blocker, when CI passes, and for the run's named outcome. Not allowed on schedule loops. |
| `ci` | CI policy | omitted | Required checks and fix loop after an agent pushes. An issue or pull request loop with `ci` must declare `labels.on_green`. |
| `check` | check run name | omitted | Name of the GitHub check run that usine posts on the head of the pull request that started each run, such as `usine/walkthrough`. Only pull request loops accept it. See [Check run](#check-run). |

For example, choose the issue stream, agent `developer`, approval `required`, label `ready-for-agent`, and this condition:

```cel
item.state == "OPEN"
```

Use a task such as:

```text
Complete issue {{ item.number }}: {{ item.title }}.
Remove ready-for-agent before editing. Open a pull request that closes the issue.
Run the repository checks and push before finishing. Do not merge.
```

## Trigger

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `on` | `issue`, `pr`, or `schedule` | required | State stream evaluated by the trigger. |
| `label` | label name or list of label names | omitted | Labels of which an issue or pull request must have at least one. Not allowed on schedule triggers. |
| `without` | list of label names | omitted | Labels of which an issue or pull request must have none. Not allowed on schedule triggers. |
| `if` | boolean CEL expression | required unless `label` is set | Condition evaluated against the stream's `item` and `repo` variables. |
| `cron` | five-field cron string | required for schedules | Scheduled times, accepted only with the schedule stream. |
| `tz` | IANA time zone | `UTC` | Time zone for a schedule trigger. |

An issue or pull request trigger matches when the item has one of the `label` labels, none of the `without` labels, and its `if` condition is true. A trigger that sets only `label` matches every item with that label, and a trigger that sets neither `label` nor `if` fails to load. For example, this review trigger declares the labels it starts on and keeps the other checks in `if`:

```yaml
trigger:
  on: pr
  label: ready-for-review
  without: [review-passed, ready-to-merge]
  if: item.state == "OPEN" && !item.isDraft && item.mergeable != "CONFLICTING"
```

usine evaluates `if` only on items that pass the label checks. When an item doesn't match, usine logs `Item did not match its loop trigger` with a `reason`: `missing-label` when the item has none of the `label` labels, `excluded-label` when it has a `without` label, and `condition-false` when `if` is false.

Label names compare without case sensitivity, so `label: Ready` matches an item labeled `ready`. A label can't appear in both `label` and `without`, and a list can't repeat a label. `if` can also read labels, for example to check who added one through `item.labelEvents`. A label in `label`, `without`, or the condition that `usine.yaml` doesn't declare under `labels` still loads, but usine logs `Loop trigger references an undeclared GitHub label`, and the loop's page, under the project's **Loops**, shows a warning under its trigger. The loop's page shows `label` and `without` above the condition. In the loop form, choose them from the declared labels.

For example, a weekly schedule uses cron `0 6 * * 1`, time zone `Europe/Paris`, and condition `true`. After downtime, only the latest missed tick fires, once per selected repository. On a daylight saving change, a local time that the clock skips fires later by the length of the gap, so `30 2 * * *` fires at 03:30 on the spring-forward day in `Europe/Paris`. A local time that occurs twice fires at both instants.

Polling evaluates changed issues and pull requests, and refreshes open pull requests for mergeability changes. A matching item state opens one run; timestamps alone do not create another state. A changed state can supersede a run before its first attempt. A false condition revokes runs with no started attempt; running attempts continue. A queued event is rechecked before its run opens. A queued trigger match keeps its saved settings and takes the current definition of its loop's agent. If the recheck fails or times out, usine logs a warning: a trigger match opens all the same, and a CI fix stays queued until a later reconciliation can read its pull request.

Issue and schedule attempts start detached at the latest default-branch commit. Pull request attempts start detached at the recorded head commit. A task that pushes to a pull request must tell the agent to check out its source branch first.

## Selector

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `repos` | non-empty list of repository names | omitted | Registered repository names matched without case sensitivity. |
| `tags` | non-empty list of tags | omitted | Registry tags, any one of which matches a repository. |

Set one or both fields, without duplicates. With both, a repository must appear in `repos` and have a tag in `tags`. For example, `repos` containing `acme/widgets` and `tags` containing `backend` selects that repository only if it has the tag and belongs to the project.

## Approval

A conditional approval uses the trigger's variables. `true` requires approval; `false` starts automatically. An evaluation error requires approval and logs its reason. For example:

```cel
item.labelEvents["ready-for-agent"].actor.type != "User"
```

This requires approval for labels applied by bots, board moves made through the App, and labels with unavailable actor history. The decision is recorded with the event. Retry retains it; **Run again** evaluates the current condition against the saved payload.

## Cycle budget

Each loop counts its runs separately. A retry uses the same reservation; cancellation before the first attempt returns it. Schedule loops do not use cycle budgets. When a loop exhausts its allowance, **Cycle budget exhausted** appears in **Needs attention**, and new work on the item waits for an operator reset. Existing admitted runs can finish. Label edits and restarts preserve the budget.

The entry identifies the most recently blocked loop, including a loop blocked by another loop's exhausted allowance. If you dismiss the entry, a later blocked event raises it again. Repeated polling of the same blocked events preserves the dismissal. **Reset cycle budget** answers the item's ask and requests fresh trigger evaluation.

## Permissions

`read` gives the attempt token `contents: read` and omits `workflows` while retaining issue and pull request writes for reviews, comments, and labels. GitHub refuses code pushes with that token. A pre-push hook also explains the restriction. Failed read-only attempts create no salvage branch. `write` gives the token `contents: write` and `workflows: write`, permitting code pushes, changes under `.github/workflows/`, and pull request updates. `workflows: write` is optional: if the App's installation withholds **Workflows**, the token omits it, and GitHub refuses any push that adds, changes, or deletes a workflow file. GitHub can also refuse a push that brings workflow changes into a branch, such as a merge of the base branch after a workflow changed there, so a fix or rebase run on such a branch fails until a person updates the branch. A change to the grant applies to the next token usine mints, including the hourly renewal inside a running attempt.

The setting limits the attempt's token. Local children run as the orchestrator's Unix user and can access that user's other credentials. SSH attempt containers mount only their checkout and credential directory. See [Workers](/reference/configuration/workers/).

## Label changes

`labels` declares the label changes that usine applies to the issue or pull request that started the run, so the agent doesn't change them:

```yaml
labels:
  on_start:
    remove: [ready-for-agent]
    add: [agent-in-progress]
  on_question:
    add: [ready-for-agent]
  on_blocked:
    remove: [agent-in-progress]
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `on_start` | label change | omitted | Applied when an attempt of the run starts, before the agent runs. |
| `on_question` | label change | omitted | Applied when an attempt ends with a question, from `[usine:question]` or from the decision model. |
| `on_blocked` | label change | omitted | Applied when an attempt ends with a blocker, from `[usine:blocked]` or from the decision model. |
| `on_green` | label change with `pull_request` | required with `ci`, otherwise not allowed | Applied when CI on the pushed head passes. See [Labels when CI passes](#labels-when-ci-passes). |
| `outcomes` | named outcomes | omitted | The run's successful ends. The agent picks one, and usine applies its label change when the run succeeds. See [Outcomes](#outcomes). |

Each label change has `add` and `remove`, two lists of label names that default to `[]`. usine adds the labels, then removes the others. A label can't be in both lists of one change, and labels that differ only in letter case are rejected. Adding a label that the item has and removing one that it doesn't have change nothing, so a retry or a later attempt of the run applies the change again safely.

usine applies `on_start` once the attempt has started, not when the run opens. A run that waits for its approval or for a worker slot, or an event that waits behind another run on the item, keeps the item's labels, so the trigger still matches and the run isn't revoked. A reattached attempt doesn't apply the change again. If GitHub refuses the change, the agent doesn't start: the attempt fails with an `InfraFailure` that names the refused change, and usine retries it.

usine applies `on_question` and `on_blocked` when the attempt ends with its question or blocker, before it records the run as failed. If you cancel the run while usine writes the change, usine reverts the change. If GitHub refuses the change, the attempt keeps its question or blocker, and its entry in **Needs attention** names the change that GitHub refused and why. To keep the item in its lane after a question, add the trigger label back in `on_question`. The loop doesn't run on the item's state after the change, even though that state matches the trigger; it runs again once the item changes after that, for example when you answer the question.

usine reads the changes from the loop's current definition when it applies them, and writes them with the GitHub App's token. The run page shows them apart from the agent's own label changes. usine logs each applied, refused, and skipped change with the run, attempt, loop, and labels.

When a loop declares `labels`, usine adds a sentence to the task, before any outcome list and CI instructions, that tells the agent that usine moves the item's labels and not to add or remove labels. The task that usine records for a CI fix excludes the sentence, and the fix's task gets the sentence of its own loop.

A schedule loop can't set `labels` because its runs have no item to label; the loop fails to load with a schema error at `labels`. A label that the loop's project doesn't declare still loads, but usine logs `Loop label change uses a label that isn't declared`, and the loop's page, under the project's **Loops**, shows a warning under **Label changes**.

### Labels when CI passes

`labels.on_green` declares the labels that usine changes when CI on the head that an attempt pushed passes. `add` and `remove` change the item that started the run. The same pair under `pull_request` changes the pull request whose CI passed. An issue loop that ends with a pull request clears the issue's progress label and moves the pull request to review:

```yaml
ci:
  fix_loop: widgets/act-on-findings
  timeout_seconds: 1800
labels:
  on_start:
    remove: [ready-for-agent]
    add: [agent-in-progress]
  on_green:
    remove: [agent-in-progress]
    pull_request:
      add: [ready-for-review]
```

Every list defaults to `[]`, so `on_green: {}` says that the loop changes no label when CI passes. A loop with a `ci` policy must declare `on_green`, and a loop without one can't; the loop fails to load with a schema error at `labels.on_green`. For a pull request loop, the item that started the run is the pull request, so `pull_request` is rejected with a schema error at `labels.on_green.pull_request`. A schedule loop can't set `labels`, and its CI wait changes no label.

usine reads `on_green` from the loop's current definition when the attempt ends and records the changes, with the item and pull request numbers, on the CI wait. When CI passes, usine applies the recorded changes, so a later edit of the loop doesn't change a wait that already started. A CI fix inherits the recorded changes of the run it fixes, and its own wait applies them before those of the fix loop's `on_green`. usine applies a change that repeats an earlier one only once.

If the run's loop isn't configured anymore when the attempt ends, the wait records only the inherited changes. When CI on its head passes, usine applies them, and the run fails in **Needs attention** with **Labels not applied**, a `MissingLabelsFailure` whose message names the loop whose `on_green` changes are missing, so that you apply them and mark the failure resolved. The agent did nothing wrong, so statistics don't count the run or its attempt as failed. A CI fix of such a wait carries the missing loop along, and green CI on the fix asks for that loop's labels too. A wait on a pull request that was merged passes as usual.

### Outcomes

`labels.outcomes` names the ways a run can succeed. The agent picks one, and usine applies its label change to the issue or pull request that started the run. A review loop declares its verdicts:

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

Each outcome name is kebab-case and unique in the loop. `when` is required: it tells the agent when its work ends with that outcome. `add` and `remove` default to `[]`, so an outcome can change no label, and a label can't be in both lists.

The agent starts its final report with `[usine:outcome <name>]`, for example `[usine:outcome findings]`. usine adds the instructions to the task after the label sentence: one line per outcome with its marker and its `when` text, on one line. You don't write them in the prompt. The task that usine records excludes them. A child's report with the marker decides the same way, and the decision model doesn't answer a report with an outcome marker. `[usine:question]`, `[usine:blocked]`, and `[usine:failed]` take precedence over an outcome marker.

When an attempt of a loop with outcomes would succeed:

- If its report names a declared outcome, usine applies the outcome's label change, records the outcome on the attempt, and the run succeeds. The run page shows the outcome of each attempt.
- If its report has no outcome marker, or names an outcome that the loop doesn't declare, the attempt and run fail with an `AgentFailure` in **Needs attention**. The message names the loop's outcomes. usine applies no label and picks no default. The attempt keeps the report, which the run page shows under **Final report**.
- A loop with exactly one outcome and no `ci` policy needs no marker: every successful attempt ends with that outcome, and usine adds no outcome list to the task.

If GitHub refuses the outcome's label change, the attempt and run also fail with an `AgentFailure` in **Needs attention** that names the change. If you cancel the run while usine writes the change, usine reverts it.

The **Needs attention** entry of a run that failed without an outcome that usine could apply lists the loop's outcomes. Pick one to apply its label change, record it on the attempt, resolve the failure, and close the run as succeeded. The operator API does the same with `POST /api/runs/{runId}/pick-outcome`. usine reads each outcome's label change from the loop's current definition when it applies it, and logs each decision: an applied outcome, a missing marker, an undeclared name, and an outcome that the operator picked.

#### Outcomes on a loop with a CI policy

On a pull request loop with a `ci` policy, CI decides how a run ends, and an outcome applies only when the attempt pushed no new head. When an attempt of such a loop would succeed, usine compares the head of the pull request that it harvested from the checkout with the head in the trigger's payload, `item.headRefOid`:

- A different head: the run waits for CI on it, and `on_green` applies when CI passes. usine ignores an outcome marker and logs `Ignored the report's outcome marker: the Attempt pushed a new head, so CI decides the Run`.
- The same head: no CI wait starts, and `on_green` doesn't apply. The report must start with the marker of a declared outcome, even for a loop with one outcome, and usine applies that outcome's label change. Without one, the attempt and run fail with an `AgentFailure` in **Needs attention** whose message says that the attempt pushed no commit. If the loop declares outcomes, you can pick one there.

For such a loop, usine adds the outcome list to the task even for one outcome. The list tells the agent that the outcome applies only when it pushes no commit. An issue loop has no starting head, so CI decides each of its runs: an issue loop with a `ci` policy can't declare `outcomes`, and fails to load with a schema error at `labels.outcomes`. usine ignores an outcome marker in its report and logs `Ignored the report's outcome marker: no pull request started the Run, so CI decides the Run`.

For example, a fix loop whose agent finds nothing to fix ends with `[usine:outcome nothing-to-fix]` instead of sending the pull request back to review with an unchanged head:

```yaml
ci:
  fix_loop: widgets/act-on-findings
  timeout_seconds: 1800
labels:
  on_green:
    add: [ready-for-review]
  outcomes:
    nothing-to-fix:
      when: You found nothing to fix and pushed no commit.
      add: [ready-for-review]
```

#### Retired outcome labels

Earlier versions required a verdict label with `outcome_labels`. `labels.outcomes` replaces it, with no compatibility period. A loop file or stored loop that sets `outcome_labels` to a non-empty list fails validation with a message that names `labels.outcomes`. Earlier versions exported and stored `outcome_labels: []` for every loop without outcome labels: usine ignores an empty list in a loop file and logs a warning, and removes it from a stored loop when it opens the configuration, in a revision with the message `Removed empty outcome_labels, which usine ignores`. When usine opens a stored configuration that has such a loop, it quarantines that loop, runs the others, and logs `Quarantined a stored loop that the current rules reject; rewrite it as the message says`. The project's **Loops** page shows the stored text of the loop and the message. Rewrite the loop with `labels.outcomes` to run it again; the loop keeps its paused or running state. See [Stored configuration](/reference/configuration/config/#stored-configuration).

## Priority

Worker slots go first to reattached attempts, then waiting runs by descending priority, later authored label lane, and oldest event. Runs without a matching lane follow ranked runs of equal priority.

A priority expression must return a safe integer between -9007199254740991 and 9007199254740991. It reads the saved event snapshot when a run requests a slot. Evaluation failures use `0` and log a warning. Existing reservations keep their rank. For example:

```cel
item.labels.nodes.exists(label, label.name == "low-priority") ? -1 : 0
```

**Overview** shows the evaluated priority and number of runs ahead. **Preview** shows priorities for stored matches.

## Task templates

`{{ expression }}` inserts a scalar CEL result: string, integer, unsigned integer, double, boolean, or null. A list or object must be converted to a scalar, such as `{{ item.labels.nodes.map(label, label.name).join(", ") }}`. Each interpolation ends at the next `}}`; there is no escape for a literal opening delimiter.

Schema, expression, and reference checks run before saving. An unknown agent or selector reference rejects the revision. A nullable field can still cause an evaluation failure on a particular item. For issue and pull request triggers, **Needs attention** identifies the loop, item, and expression; other work continues. Failed items are evaluated again after an item change, restart, or applied revision. Failed schedule ticks are evaluated at the next wake.

Each child receives the rendered task and the agent's persona. Fixed instructions require foreground checks, pushed work, `COMMENT` reviews, and the signature `— usine agent: <name>` on GitHub prose. `[usine:blocked]` reports an unresolved blocker; `[usine:question]` asks for an operator decision.

## Check run

A pull request loop that sets `check` gets one GitHub check run with that name for each run, on the head in the run's trigger payload. The name has at most 100 characters, without leading or trailing spaces. An issue or schedule loop with `check` fails validation. The name is saved with the event, so a later edit of the loop doesn't change the check run of an existing run.

usine posts the check run with the App's installation token and updates the same check run as the run changes:

| Run | Check run |
| --- | --- |
| An attempt runs, or the run waits for CI | **In progress** |
| The run closes, and the head has a stored output of the loop, from this run or an earlier one | **Success** |
| The run closes without such an output | **Failure** |
| You cancel the run after its first attempt started | **Cancelled** |

usine posts nothing before the first attempt starts, and nothing for a run that closes before then. A retried run sets its check run to **In progress** again. An output counts when its `commit` is the head and an attempt of the loop that succeeded stored it; see [Step outputs](/reference/configuration/agents/#step-outputs).

The check run's **Details** link opens the pull request's task page in the web UI, at the origin that `usine up --origin` or `USINE_ORIGIN` sets, or else at `http://127.0.0.1:<port>`.

Posting needs **Checks: read and write** on the App's installation. When the installation grants **Checks: read-only**, runs still succeed without a check run, and **Needs attention** shows **Check run not posted** for each loop that sets `check`. usine reads the grant again when the installation token renews, within an hour.

CI waits leave out the check runs that the App posts, so a pending or failed check run of usine never holds or fails a CI wait.

## CI policy

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `fix_loop` | qualified loop identity | required | Active pull request loop that selects this repository and handles failed checks or merge conflicts that prevent checks from starting. |
| `timeout_seconds` | integer, 1–86400 | required | Maximum CI wait after the agent session ends. |

For example, use fix loop `widgets/act-on-findings` and timeout `1800`. The fix loop and timeout are saved with the event, so later configuration edits do not remove them from an existing run. [Connect review and fix loops](/guides/review-fix-loops/) describes a fix loop.

usine adds instructions to the end of the task that tell the agent to push its commits to the pull request's branch before it ends, and not to wait for CI. The agent ends with an ordinary report. The task that usine records excludes the instructions.

When an attempt of a loop with a `ci` policy succeeds, usine reads the pull request and the pushed head from the checkout: the open pull request from the run's repository whose branch on origin is at the checkout's HEAD. The run waits for CI on that head, with the loop's fix loop and timeout and the label changes of `labels.on_green`. If usine can't find such a pull request, the attempt fails with a message that says why, for example `no open pull request has branch usine/fix as its head`. A failed `git` or GitHub read is an `InfraFailure`, which usine retries; the other reasons are an `AgentFailure`.

### Retired CI handoff and CI labels

Earlier versions asked the agent to end with a CI handoff, a marker and a JSON object that named the pull request, the head, and the labels to apply, and read the labels to apply from an `on_green` list in the `ci` settings. Both were removed with no compatibility period:

- A report that still ends with the handoff is ordinary text. usine doesn't apply the labels that it names, and the wait uses the harvested head.
- A loop file with `on_green` in its `ci` settings fails validation with a message that names `labels.on_green`.
- When usine opens a stored configuration with a loop that sets `on_green` in its `ci` settings, or an issue or pull request loop with a `ci` policy and no `labels.on_green`, it quarantines that loop, runs the others, and logs `Quarantined a stored loop that the current rules reject; rewrite it as the message says`. Rewrite the loop with `labels.on_green` to run it again; the loop keeps its paused or running state. See [Stored configuration](/reference/configuration/config/#stored-configuration).
- A run that an earlier version left waiting for CI keeps its recorded label changes. Earlier versions added the loop's `ci.on_green` changes only when CI passed, so when CI on its head passes, usine applies the recorded changes, and the run fails in **Needs attention** with **Labels not applied**, whose message asks you to apply the loop's labels. A CI fix of such a run inherits its recorded changes and that they lack the loop's, so green CI on the fix asks for them too.

