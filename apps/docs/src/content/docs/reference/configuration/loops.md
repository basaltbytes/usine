---
title: Loops
description: Stored loop fields, triggers, selectors, tasks, approval, label changes, and queue priority.
---

Manage loops in **Configuration > Loops** or edit an existing loop with `usine config edit loop widgets/start-dev`. A loop belongs to a project and uses an agent from the instance. Its identity is `project/loop`; short names work only when unambiguous. New loops start paused. Review **Preview** before selecting **Resume**.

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
| `outcome_labels` | list of label names | `[]` | At least one must be added to the item during an attempt of the run before the agent completes. Not allowed on schedule loops. |
| `labels` | label changes | omitted | Labels that usine changes on the item when an attempt starts and when it ends with a question or a blocker. Not allowed on schedule loops. |
| `ci` | CI policy | omitted | Required checks and fix loop after an agent pushes. |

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

Label names compare without case sensitivity, so `label: Ready` matches an item labeled `ready`. A label can't appear in both `label` and `without`, and a list can't repeat a label. `if` can also read labels, for example to check who added one through `item.labelEvents`. A label in `label`, `without`, or the condition that `usine.yaml` doesn't declare under `labels` still loads, but usine logs `Loop trigger references an undeclared GitHub label`, and the loop's page in **Configuration > Loops** shows a warning under its trigger. The loop's page shows `label` and `without` above the condition. In the loop form, choose them from the declared labels.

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

## Outcome labels

Set `outcome_labels: [review-passed, agent-review-findings]` for a review loop that must publish a verdict. Before usine accepts the agent's completion, it reads the item's label events from GitHub. One of the configured labels must have been added during the attempt by the GitHub account that the attempt writes as. A retry can also reuse a verdict that an earlier attempt of the same run added during that earlier attempt, even when adding the label again produces no new GitHub event. The label counts even if it was removed before the attempt settled, for example by a fix loop that removes `agent-review-findings` when it starts its run. A label added between two attempts, or left on the item from an earlier run, doesn't count. Label names match without case sensitivity.

Attempts on local, SSH, and Cloudflare workers write as the GitHub App's bot account, which usine also uses for `on_green` labels and board moves. Attempts on exe.dev workers write as the exe.dev GitHub integration's bot account. usine records the worker's kind when an attempt starts, so a later change to the worker's kind doesn't change the account that it reads for that attempt.

GitHub records no event when a label is added to an item that already has it. If a verdict label from an earlier run is still on the item, the task must remove that label before adding it again; otherwise the run fails with a missing outcome label. For example, require the agent to remove both verdict labels, then add the one for its result.

If usine can't read the label events, it checks the item's current labels instead. If no configured label counts, the attempt and run fail with `AgentFailure` and appear in **Needs attention**. The attempt keeps the agent's final message and recorded facts, and the run page and run drawer show that message under **Final report**, after the failure.

The label-event read, including bot-account lookup and all accounts used by the run, has a 15-second timeout. The current-label read has its own 15-second timeout. usine retries a read twice, after one and two seconds, after timeouts, transport failures, server errors, rate limits, and responses that usine can't read, such as a body that fails partway through. A missing item, a definite refusal such as a 401, 403, or 404 response, or a timeline of more than ten pages of 100 events ends the read without a retry. If the current labels can't be read either, the attempt and run fail with `AgentFailure` in **Needs attention**. A read that times out three times takes about 48 seconds, so when both reads time out, the attempt keeps its worker slot for about 96 seconds before it fails. Verification retries only the reads; it doesn't rerun the agent.

The empty default disables verification. The requirement is saved with the event, so retry and restart retain it; **Run again** uses the current loop setting. Outcome labels apply when the agent ends. For labels applied after CI passes, use the [CI policy's `on_green`](#completion-labels) or the handoff's `on_green` actions instead. Don't list an `on_green` label in `outcome_labels`: usine checks the outcome labels when the agent ends, before the CI wait starts, so the label isn't there yet and the run fails.

A schedule loop can't set `outcome_labels` because its runs have no item to label; the loop fails to load with a schema error. Labels that differ only in letter case are rejected. A label that `usine.yaml` doesn't declare under `labels` still loads, but usine logs `Loop outcome label is not a declared GitHub label` at startup and each time it applies a configuration revision, and the loop's page in **Configuration > Loops** shows a warning next to its outcome labels.

Earlier versions accepted outcome labels on a schedule loop and labels that differ only in letter case. When usine opens a stored configuration that contains them, it removes the schedule loop's outcome labels and each repeated label, keeping the first spelling. It records the change in one configuration revision without an actor and logs `Removed stored outcome labels that the loop rules reject` for each loop. If the configuration is still invalid after this change, usine leaves the stored values unchanged and logs `Kept stored values; the upgraded configuration is invalid` with the problems. See [Stored configuration](/reference/configuration/config/#stored-configuration). In **Configuration > History**, a stored loop value that the current rules reject appears as YAML of its stored fields.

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

Each label change has `add` and `remove`, two lists of label names that default to `[]`. usine adds the labels, then removes the others. A label can't be in both lists of one change, and labels that differ only in letter case are rejected. Adding a label that the item has and removing one that it doesn't have change nothing, so a retry or a later attempt of the run applies the change again safely.

usine applies `on_start` once the attempt has started, not when the run opens. A run that waits for its approval or for a worker slot, or an event that waits behind another run on the item, keeps the item's labels, so the trigger still matches and the run isn't revoked. A reattached attempt doesn't apply the change again. If GitHub refuses the change, the agent doesn't start: the attempt fails with an `InfraFailure` that names the refused change, and usine retries it.

usine applies `on_question` and `on_blocked` when the attempt ends with its question or blocker, before it records the run as failed. If you cancel the run while usine writes the change, usine reverts the change. If GitHub refuses the change, the attempt keeps its question or blocker, and its entry in **Needs attention** names the change that GitHub refused and why. To keep the item in its lane after a question, add the trigger label back in `on_question`. The loop doesn't run on the item's state after the change, even though that state matches the trigger; it runs again once the item changes after that, for example when you answer the question.

usine reads the changes from the loop's current definition when it applies them, and writes them with the GitHub App's token. The run page shows them apart from the agent's own label changes. usine logs each applied, refused, and skipped change with the run, attempt, loop, and labels.

When a loop declares `labels`, usine adds a sentence to the task, before any CI handoff instructions, that tells the agent that usine moves the item's labels and not to add or remove labels. If the loop also sets `outcome_labels`, the sentence lets the agent add one of them. The task that usine records for a CI fix excludes the sentence, and the fix's task gets the sentence of its own loop.

A schedule loop can't set `labels` because its runs have no item to label; the loop fails to load with a schema error at `labels`. A label that `usine.yaml` doesn't declare under `labels` still loads, but usine logs `Loop label change uses a label that isn't declared`, and the loop's page in **Configuration > Loops** shows a warning under **Label changes**.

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

## CI policy

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `fix_loop` | qualified loop identity | required | Active pull request loop that selects this repository and handles failed checks or merge conflicts that prevent checks from starting. |
| `timeout_seconds` | integer, 1–86400 | required | Maximum CI wait after the agent session ends. |
| `on_green` | list of label changes | omitted | Labels that usine changes when CI passes, whether or not the agent ended with a CI handoff. `[]` means the loop changes no labels. |

For example, use fix loop `widgets/act-on-findings` and timeout `1800`. The fix loop and timeout are saved with the event, so later configuration edits do not remove them from an existing run. [Connect review and fix loops](/guides/review-fix-loops/) describes the agent handoff and completion labels.

### Completion labels

Each `on_green` entry names an item and the labels to add or remove on it:

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `item` | integer CEL expression | required | Number of the issue or pull request to change. |
| `add` | list of label names | `[]` | Labels to add. |
| `remove` | list of label names | `[]` | Labels to remove after the additions. |

The `item` expression reads the trigger's `item` and `repo` variables and `pullRequest.number`, the pull request whose CI passed. For example, an issue loop that ends with a pull request moves the pull request to review and clears the issue's progress label:

```yaml
ci:
  fix_loop: widgets/act-on-findings
  timeout_seconds: 1800
  on_green:
    - item: pullRequest.number
      add: [ready-for-review]
    - item: item.number
      remove: [agent-in-progress]
```

usine checks each expression when you save the loop. It evaluates them when CI passes, against the event's saved `item` payload, using the loop's current `on_green`. If the agent's CI handoff also has `on_green` changes, usine applies the handoff's changes first and then the loop's, and applies a change that repeats an earlier one only once. A CI fix inherits both. If an expression fails when CI passes, usine applies no labels and the run appears in **Needs attention**. If an expression fails when a fix run starts, usine logs a warning and the fix inherits only the handoff's changes. When `on_green` lists labels, the CI handoff instructions that usine adds to the task tell the agent that the handoff's `on_green` can be empty.

When CI passes on an open pull request, neither the handoff nor the loop names a label change, and the loop doesn't set `on_green`, the attempt and run fail with `AgentFailure` in **Needs attention**. The message names the pull request, which has no completion labels, so no loop picks it up. Apply the labels by hand, then mark the failure resolved. For later runs, declare the labels in `on_green`, or set `on_green: []` if the loop changes no labels when CI passes. With `on_green: []`, the run succeeds and usine applies only the handoff's label changes, if any.
