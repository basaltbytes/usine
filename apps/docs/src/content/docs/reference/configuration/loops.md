---
title: Loops
description: Stored loop fields, triggers, selectors, prompts, approvals, label changes, priorities, and CI policy.
---

Manage loops on `<Project> > Loops` (Flow view or List view) or edit one with `usine config edit loop widgets/start-dev`. Each loop belongs to one project (`project/loop`) and references an instance agent. New loops start paused; inspect **Preview** before selecting **Resume**.

## Loop

Field names below match the text editor and [Import and export format](/reference/configuration/import-export/); the Flow view drawer provides controls for the same fields.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| name | kebab-case string | required | Unique loop name within its project. |
| `trigger` | trigger | required | Stream and matching condition that open runs. |
| `tools` | list | `[]` | [Plugin tools](#agent-tools) available to the agent. |
| `tool_budget` | integer ≥ 1 | `200` | Maximum plugin tool calls per attempt. |
| `agent` | agent name | required | Instance agent used for attempts. |
| `workers` | non-empty unique list of worker names | all configured workers | Optional subset of configured workers eligible to run this loop. Intersects with the agent's `workers` when both are set. |
| task | non-blank Markdown | required | Prompt template rendered when the trigger matches. |
| `selector` | selector | all project repositories | Subset of project repositories the loop applies to. |
| `approval` | `none`, `required`, or boolean CEL expression | `none` | Whether new runs wait for operator approval. |
| `step` | non-empty string | `run` | Name of the run's step in attempt IDs and logs. |
| `item` | `exclusive` or `shared` | `exclusive` | [Branch access](#item-access) on an item stream. Omit this key on streams without items, such as schedules. |
| `max_cycles` | integer ≥ 1 | `3` | Maximum charged runs this loop opens on one item between operator resets. |
| `permissions` | `write` or `read` | `write` | Repository content access of each attempt's GitHub token. |
| `priority` | integer or integer CEL expression | `0` | Queue priority (higher runs first). |
| `labels` | label changes | omitted | Labels usine adds or removes at attempt start, on question/blocker, on passing CI, and for named outcomes. Not allowed on schedule loops. |
| `ci` | CI policy | omitted | CI wait settings and fix loop after an agent pushes. Requires `labels.on_green` on issue and pull request loops. |
| `check` | check run name | omitted | GitHub check run posted on the triggering pull request's head (such as `usine/walkthrough`). Pull request loops only. See [Check run](#check-run). |

Example prompt (with `on: github.issue`, `label: ready-for-agent`, `if: item.state == "OPEN"`, and `labels.on_start.remove: [ready-for-agent]`):

```text
Complete issue #{{ item.number }}: {{ item.title }}.
Open a pull request that closes the issue.
Run the repository checks and push before finishing. Do not merge.
```

## Item access

Choose **Item access** in the loop editor. Keep **Exclusive** for a loop that can push to the item's branch. Choose **Shared** for a loop that only reads the branch, even if it posts a review or updates a ticket. The `permissions` setting controls the token separately.

An exclusive run holds its item from admission through approval, worker and CI waits until it closes. Shared loops can run together. An earlier queued exclusive loop goes before later readers. A CI fix for the exact head that a run awaits can start so the waiting run can hand off to it. An issue and its pull request are separate items.

A queued event opens no run and changes no labels. **Overview** names the loop that holds the item. When the item becomes available, usine rechecks the newest event of each waiting loop in the order that the loops first queued. It uses the current item access setting and the task rendered when the event matched. See [Two loops on one label](/guides/write-a-loop/#two-loops-on-one-label).

## Trigger

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `on` | Plugin stream, `usine.run`, or `usine.need` | required | Stream evaluated by the trigger. usine also reads the earlier names `issue` and `pr`, and writes the new name the next time it saves the loop. |
| `label` | label name or list | omitted | Match items that have at least one listed label (not allowed on `schedule`). |
| `without` | list of label names | omitted | Skip items that have any listed label (not allowed on `schedule`). |
| `if` | boolean CEL expression | required unless `label` is set | Condition evaluated against the stream variables and `repo`. |
| `backfill` | boolean | the stream's default: `true` for `github.issue` and `github.pr` | Whether the loop also handles the items that last changed before it became subscribed (not allowed on `schedule`). See [Backfill](#backfill). |
| `cron` | five-field cron string | required for `schedule` | Recurring schedule (accepted only with `on: schedule`). |
| `tz` | IANA time zone | `UTC` | Time zone for `cron`. |

Every other key of a trigger is a setting of its stream, and a key that the stream doesn't declare fails validation at that key: `cron` on a `github.issue` loop fails at `trigger.cron`. A loop on a stream that no plugin registers fails at `trigger.on`, with a problem that lists the registered streams. When the stream belongs to a plugin that isn't loaded, and the configuration has an entry for that plugin or the plugin ships with usine, the loop is quarantined with that problem instead.

An issue or pull request trigger matches when the item satisfies `label` (case-insensitive, at least one present), `without` (none present), and `if` (evaluated only after the label checks pass). A label cannot appear in both `label` and `without`, and a trigger with neither `label` nor `if` fails validation:

```yaml
trigger:
  on: github.pr
  label: ready-for-review
  without: [review-passed, ready-to-merge]
  if: item.state == "OPEN" && !item.isDraft && item.mergeable != "CONFLICTING"
```

Labels referenced in `label`, `without`, or `if` that the loop's project does not declare still load, but log a warning and display a warning in the loop UI.

### Backfill

A loop becomes subscribed to its stream when it is created, when its trigger changes (`on`, `if`, `label`, `without`, `backfill`, or a setting), and when it is resumed, whichever is latest. With `backfill: false`, the loop skips an item that last changed before that time: it opens no run for it and records nothing for it, and evaluates the item the next time it changes. With `backfill: true`, the loop evaluates every item, including the ones that existed before it was enabled. Each stream declares the default for a loop that doesn't set `backfill`:

- `github.issue` and `github.pr` default to `true`: a new or changed loop evaluates the open items that already match it, such as the issues that already carry its `label`. Setting or changing `backfill` on a GitHub loop makes usine read the repository again, so its existing items are evaluated under the new value.
- A stream that a plugin adds declares its own default.
- `schedule` has no items, and refuses `backfill`.

```yaml
trigger:
  on: github.issue
  label: ready-for-agent
  backfill: false # only the issues that change after the loop is resumed
```

A resumed loop starts a new subscription, so with `backfill: false` it doesn't handle the items that changed while it was paused.

Schedule triggers fire once per selected repository on each tick (after downtime, only the latest missed tick fires; skipped DST local times shift forward by the gap, while repeated DST times fire twice).

Polling deduplicates matching item states so timestamps alone do not open duplicate runs. A changed state supersedes an unstarted run of the same loop, a false condition revokes an unstarted run (active attempts finish), and queued events are rechecked before opening (adopting the agent's current definition). Issue and schedule attempts start detached at the default branch head; pull request attempts start detached at `item.headRefOid`, so tasks that push must check out `{{ item.headRefName }}`.

## Selector

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `repos` | non-empty list of repository names | omitted | Case-insensitive repository names within the project. |
| `tags` | non-empty list of tags | omitted | Registry tags (matching any tag). |

When both are set, a repository must appear in `repos` and carry a matching tag.

## Worker targeting

By default, a loop's runs execute on any configured worker that has a free slot. Set `workers` in the loop's frontmatter, in the agent's frontmatter, or in both to restrict runs to specific configured workers:

```yaml
workers: [worker-one]
```

- When only the loop or only the agent sets `workers`, runs target that list.
- When both set `workers`, runs target their intersection. Configuration validation rejects an empty intersection or an unknown worker name, and refuses deleting a worker still referenced by an agent or loop, including a quarantined loop.
- A change to `workers` applies to queued runs. A queued run keeps the agent that it was submitted with, so changing the loop's `agent` doesn't move it to the new agent's workers.
- After you delete or rename a loop, its remaining runs and their retries keep the `workers` that the loop had when each run opened.
- **Edit and retry** can't change a run's agent if the new agent, or the agent that the run opened with, sets `workers`. After an edit that changed the agent, **Retry with current agent** is refused if either agent sets `workers` now.
- **Run again** and **Edit and run again** refuse an agent whose `workers` have no worker in common with the loop's current `workers`. The message names both lists to anyone who can run the item again.
- Reattaching attempts still return to the worker where the attempt is already running.
- In the web and desktop apps, only instance admins see workers in the lists and facts of loops and agents. A loop's editor and source show the loop's own `workers` to everyone who can open them.

### Limits

- A run limited to a worker that is paused or busy waits for that worker, even when another worker is free.
- After a restart, a finished attempt of a run limited to a paused worker stays **Running** until you unpause the worker.
- If you edit a run to use another agent and that agent gets `workers` afterward, **Retry** and automatic retries of the run still use the workers of the agent that the run opened with.

## Work repository

By default, the run checks out the repository that supplied the event. Set `repository` in the loop's frontmatter to run in another repository in the same project. Both repositories must match the loop's selector.

```yaml
repository: acme/backend
```

You can also select the repository with a CEL expression that returns a string.

```yaml
repository: { expression: "item.title.startsWith('Web') ? 'acme/web' : 'acme/backend'" }
```

usine evaluates the expression after the trigger matches. If the result doesn't name a repository the loop selects in its project, **Needs attention** shows a repository error and no run opens. A stream without a source repository requires `repository`. A loop with `check` must omit it.

A schedule loop with `repository` must match exactly one repository in its project. If it matches more than one, usine rejects the save, including changes to the project's repositories. Narrow the loop's `selector` to one repository or omit `repository` to run in each matching repository on every tick.

When the work repository differs from the source repository, the run starts at the default branch's `HEAD`. The attempt uses the work repository's credentials. Start labels still apply to the source item. When CI passes, usine skips item labels for an item outside the work repository. Pull request labels still apply to the run's pull request.

## Approval

A CEL approval expression uses the trigger's variables: `true` requires approval, `false` admits automatically, and evaluation errors default to requiring approval:

```cel
item.labelEvents["ready-for-agent"].actor.type != "User"
```

The approval decision is stored with the trigger event: whether an approval is required, the condition, and who set each label. A waiting run shows what asks for the approval: the label whose history the condition reads and who added it, or **Condition met**, **Always asks**, or **Condition can't be evaluated**. **Retry** keeps it, while **Run again** re-evaluates the current condition against the saved payload.

With a [personal identity](/guides/use-your-github-login/), usine's label changes and the agents' pull requests, comments, and reviews have your account as their actor or author, so those fields can't tell your changes from usine's. An approval expression that reads who made a change (one that contains `labelEvents`, `actor`, or `author`, anywhere in the expression) always requires approval. The run then shows **Personal GitHub identity** as what asks for the approval.

## Cycle budget

Each loop can refund up to three runs per item between budget resets. Outcomes with `charge: false`, CI fixes, and [runs that only merge the base branch](#runs-that-only-merge-the-base-branch) share these three refunds. After the third refund, every subsequent run counts toward `max_cycles` until the next reset.

A CI fix qualifies for a refund when every failed check run and commit status on the pull request also reports `failure` on the base branch’s head commit. The fix task lists the matching checks and that commit. A missing, passing, or unfinished check on the base leaves the fix charged. **Needs attention** and the desk show refunded runs separately from charged runs.

On private repositories, the GitHub App needs **Commit statuses: read-only** to compare failures. Setup requests this optional permission. Only the shared orchestrator token includes it, and only when the installation grants it. If GitHub refuses access to commit statuses, the fix stays charged.

Each loop tracks its own `max_cycles` count per item (retries reuse the reservation; cancellations before the first attempt return it; schedule loops have no cycle budget). When exhausted, **Cycle budget exhausted** appears in **Needs attention** until an operator selects **Reset cycle budget**. For a pull request, the entry shows its size at the first run of the cycle and now, as [Retry a run](/guides/retry-a-run/#procedure) describes.

## Permissions

- `read` mints `contents: read` (omitting `workflows`) while keeping issue and pull request writes for reviews, comments, and labels. GitHub and a pre-push hook block code pushes, and failed attempts create no salvage branch.
- `write` mints `contents: write` plus optional `workflows: write` when the GitHub App installation grants **Workflows** (permission changes apply to the next minted or hourly-renewed token without restart).

Permissions apply to the GitHub token; local worker children still run under the orchestrator's Unix user, whereas SSH attempt containers mount only their checkout and credential directory.

With a [personal identity](/guides/use-your-github-login/), every attempt gets your own token, whatever its `permissions`. For `read`, only the pre-push hook stops code pushes, and nothing stops writes through the GitHub API. usine logs the loops with `permissions: read` at startup and after each configuration change, and the run page says so for each of their runs.

## Label changes

`labels` declares the GitHub label changes usine applies automatically to the triggering item so the agent does not edit labels directly (usine appends an instruction telling the agent not to modify labels):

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
| `on_start` | `{ add?, remove? }` | omitted | Applied when an attempt starts (not while queued or waiting for approval; skipped on reattach). When a restart ended the previous attempt before its agent started, the new attempt applies the change only if it was interrupted or refused. |
| `on_question` | `{ add?, remove? }` | omitted | Applied when an attempt ends with a question. |
| `on_blocked` | `{ add?, remove? }` | omitted | Applied when an attempt ends with a blocker. |
| `on_green` | `{ add?, remove?, pull_request? }` | required with `ci` | Applied when CI passes on the pushed head. See [CI-pass labels](#ci-pass-labels). |
| `outcomes` | map of named outcomes | omitted | Named successful endings with per-outcome label changes. See [Outcomes](#outcomes). |

Each change applies `add` then `remove` (both default to `[]`; a label cannot appear in both). Refused `on_start` writes fail the attempt as a retryable `InfraFailure`; refused `on_question` or `on_blocked` writes keep the question/blocker and report the refused labels in **Needs attention**. Canceling a run during a label write reverts it. Schedule loops cannot set `labels`.

### CI-pass labels

`labels.on_green` is required on issue and pull request loops with a `ci` policy (and rejected without `ci`; set `on_green: {}` for no changes). `add` and `remove` update the triggering item; on issue loops, `pull_request: { add?, remove? }` also updates the pull request whose CI passed:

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

usine snapshots `on_green` onto the CI wait when the attempt finishes, and CI fix runs inherit those changes ahead of their own `on_green`. If a loop was deleted before its attempt finished, green CI applies any inherited changes and fails the run in **Needs attention** (`Labels not applied`, excluded from failure statistics) so you can apply the missing labels and mark it resolved.

### Outcomes

`labels.outcomes` defines named successful results for a loop:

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
      charge: false
      add: [ready-for-review]
```

The optional boolean `charge` defaults to `true`. Set `charge: false` on an outcome under `labels.outcomes` or top-level `outcomes` to refund the cycle when the run succeeds with that outcome. For example, the `head-moved` outcome above lets the loop review the new commit without spending a cycle on the old one. An operator who picks the same outcome also qualifies the run for a refund. The [three-refund limit](#cycle-budget) applies in both cases.

Each outcome has a unique kebab-case key, a required `when` description, and optional `add` / `remove` lists. usine appends the outcome list to the prompt; the agent begins its final report with `[usine:outcome <name>]` (`[usine:question]`, `[usine:blocked]`, and `[usine:failed]` take precedence).

- A valid outcome marker applies its label changes and succeeds the run.
- A missing or undeclared outcome marker (or a GitHub label write error) fails the run in **Needs attention**, where an operator can select **Pick \<outcome\>** for one of the loop's outcomes (or `POST /api/runs/{runId}/pick-outcome`).
- A loop with exactly one outcome and no `ci` policy applies that outcome automatically without requiring a marker.

#### Outcomes on a loop with a CI policy

On a pull request loop with `ci`, outcomes apply only when the attempt pushes no new commit (`headRefOid` unchanged):

- **New commit pushed**: usine starts a CI wait and ignores any outcome marker; `on_green` applies when CI passes.
- **No commit pushed**: no CI wait starts; the report must start with a declared `[usine:outcome <name>]` marker (even with a single outcome), or the run fails in **Needs attention**.

Issue loops with `ci` cannot declare `labels.outcomes`.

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

#### Runs that only merge the base branch

On a loop with `ci`, usine refunds the cycle of a run that only merges the base branch into the pull request that started it. Every commit that the run adds must be a merge commit with a base branch head as a parent: the head when the run was triggered, or one from the last 100 pushes to the base branch. A merge of another commit that the base branch contains, such as a commit of a merged side branch, doesn’t qualify. A merge in which the agent resolved conflicts also qualifies. The loop needs no setting for this, and the [three-refund limit](#cycle-budget) applies.

A run gets no refund for a merge if it also pushes another commit, rebases the branch, or pushes to a different pull request, or if usine can’t read the commits from GitHub. A refund that the run already has for another reason isn’t affected.

When you retry a run, usine withdraws its refund for a merge, then checks all commits that the run added when the next attempt starts to wait for CI.

#### Retired outcome labels

`labels.outcomes` replaces `outcome_labels`. Stored loops with non-empty `outcome_labels` are quarantined on startup so other loops continue running (empty `outcome_labels: []` is stripped automatically). Rewrite quarantined loops in `<Project> > Loops` using `labels.outcomes`; see [Stored configuration](/reference/configuration/config/#stored-configuration).

## Agent tools

List the plugin tools that the agent can use in this loop. For example, if an installed plugin named `tracker` provides two tools, the following loop can read issues and archive issues in the `api` project.

```yaml
tools:
  - tracker.get_issue
  - use: tracker.archive
    with:
      projects: [api]
tool_budget: 500
```

Use the dotted name in the prompt. The tool description starts with that name on every harness. A tool must support the loop’s trigger stream. List it only once. The plugin defines the restrictions you can set in `with` and enforces them on each call. A bare name supplies empty restrictions. If the tool requires a restriction, supply it explicitly. An unavailable definition or invalid restriction quarantines the loop.

Each attempt takes its tool list and budget when it starts. All sessions that usine opens for the attempt share the budget, including after a restart. Each call counts, even if it fails. When the budget runs out, the agent receives an error and can finish with the information it has. usine waits up to 60 seconds for the plugin to start. Once the handler starts, it has 30 seconds to answer. usine truncates results larger than 24,000 bytes and adds a note. A successful action still counts as applied.

Plugin tool names must work on every harness. usine rejects a plugin at load time if a tool uses the group `mcp`, has the name `mcp` within its group, or starts with `mcp__` within its group.

The plugin uses its credential on the server. Reads appear in the session transcript. Actions also appear with the run’s effects, including their arguments and status. usine checks the arguments and restrictions before recording an action. Invalid arguments or restrictions count toward the budget and return an error to the agent without creating an action record. If saving the result fails, usine returns the handler’s answer and retries the write while the server runs.

A failed action appears in **Needs attention**. Check the external service before taking further action. An interrupted or timed-out call might have succeeded there. After a restart, the transcript shows the recovered result. The continuation prompt includes only the tool name and status. usine does not retry or undo an agent’s action when the run fails.

## Effects

Use `effects` to change labels or notify a service when work reaches a particular moment. For example, a triage loop can report an outcome without changing any labels. Declare the endpoint in [Plugin settings](/reference/configuration/plugins/#outgoing-webhooks).

```yaml
outcomes:
  real: { when: "The error is a defect in this repository." }
  noise: { when: "There is nothing to fix." }
effects:
  - use: webhook.post
    on: [outcome.real, blocked]
    with:
      endpoint: ops
      body: { text: "{{ run.loop }} needs attention at {{ run.moment }}" }
  - use: github.labels
    on: [failed, canceled]
    with: { remove: [agent-in-progress] }
```

Each entry selects one or more moments in `on`. The available moments are `start` for each attempt (an attempt that replaces one that a restart ended before its agent started doesn't repeat the label changes that applied, or the webhooks), `question`, `blocked`, `outcome` for any named outcome, `outcome.<name>` for one outcome, `ci_green`, and the four closing moments. A run closes as `succeeded`, `failed`, `canceled`, or `handed_off`. The last means CI failed and an admitted fix run took over. A run canceled before its first attempt has no effects.

The `failed` moment fires when a run closes as failed, even if you later retry the run or pick an outcome. A later success leaves failure labels in place unless you remove them explicitly. For example, remove `agent-failed` at `start` and `succeeded` to cover both retries and outcome picks.

For each item, usine applies closing changes in the order it records them. A new run or retry waits for earlier closing changes on that item before it applies its start labels. If you pick an outcome and disconnect during the label change, usine finishes the pick when the write succeeds.

**Needs attention** shows refused inline effects with the unresolved run failure, including the effect name and the reason the plugin refused it. For label changes, it shows the labels GitHub refused.

The `labels` block runs first. Entries in `effects` follow in file order on each of two paths.

- `github.labels` takes `add` and `remove` lists, and a `target` that selects [what the labels change on](#label-targets). At a nonclosing moment, a refusal stops the remaining inline changes. If usine cannot prepare one of an outcome's inline changes, it applies none of them. A refused start prevents the agent from starting. A question or blocker still stands. An outcome can be picked again. CI retries a refused write on its next poll. If usine cannot prepare a change when it creates the wait, it records the error on the attempt. When CI passes, usine applies the changes it could prepare and reports the missing change in **Needs attention**.
- All closing changes and all webhook deliveries run after usine records the moment. Each runs independently. A refusal leaves the run unchanged. In **Needs attention**, select **Send again** for a webhook or **Retry label change** for labels. Both actions reuse the saved arguments. If the retry fails, the need shows the new reason. If usine could not render the template or bind the arguments, it shows the error without **Send again**. The run page shows each attempt to apply it.

If usine cannot read the saved context for a delivery, **Needs attention** shows the error. A retry uses the same context and fails without sending anything if it still cannot be read. If usine cannot prepare the effects for an entire moment, **Needs attention** lists the run, the moment, and the reason under **Loop effects skipped**. You can open the run or dismiss the entry. There are no saved deliveries to retry. In both cases, later changes on the same item continue in order.

If the database is temporarily unavailable, usine pauses work on that item and resumes in order on a later pass. If a handler has already answered, the worker retries saving the result without sending the request again. If usine restarts before it saves the result, the usual rules for interrupted deliveries apply.

If usine stops during a closing label change, it retries the change on restart. It retries an interrupted start label change only if the same attempt is still running, or if another attempt replaces it because the restart ended it before its agent started. Canceling a retry lets the previous attempt’s closing effects finish. usine doesn't retry an interrupted webhook delivery, even when another attempt replaces the one that the restart ended. Check whether the receiver got the request before you select **Send again**.

### Label targets

`target` in a `github.labels` effect selects what the labels change on:

| `target` | Changes | Trigger streams | Moments |
| --- | --- | --- | --- |
| `item` (default) | The triggering issue or pull request. | `github.issue`, `github.pr` | All |
| `pull_request` | The pull request whose CI passed. | `github.issue` | `ci_green` |
| `opened_issue` | Every issue that the run opened. Needs at least one label in `add`, and doesn't accept `remove`. | All | `outcome`, `outcome.<name>` |

Use `opened_issue` to hand the issue that a run opens to another loop. For example, this loop labels the issue when the agent reports a defect:

```yaml
outcomes:
  real: { when: "The error is a defect in this repository, and you opened an issue for it." }
  noise: { when: "Nothing in this repository needs to change." }
effects:
  - use: github.labels
    on: [outcome.real]
    with: { target: opened_issue, add: [ready-for-agent] }
```

usine labels the issues that the agent [reports](/guides/follow-a-run/#issues-opened-by-the-agent) and that usine verifies, and tells the agent not to label them itself.

If the run ends with the outcome but reported no issue, the run fails and keeps its report. **Needs attention** shows the reason, such as `Outcome real labels the issue that this run opened, and the run reported none.` usine applies none of the outcome's inline changes, including those on the triggering item. Pick another outcome or retry the run. Picking the same outcome fails again, because usine uses the issues of the stored report.

If GitHub refuses a label after the run opened issues, the failure lists those issues. Pick the same outcome to apply the remaining changes. Before you retry the run instead, check the issues on GitHub, because a new attempt can open duplicates.

### Label effects in the Flow view

In the web app, the Flow view of **Loops** draws a line from a loop to each label that its `github.labels` effects add at `start`, `question`, `blocked`, `outcome.<name>`, or `ci_green`. The row of an outcome that labels the issues that the run opened says **Opened issue**. An effect at any other moment has no line, but its labels count as used.

The canvas shows the loops that have a trigger label or change a label, on any stream. The other loops are listed below it. To see a loop's effects, select the loop and open **Label changes**. To change them, edit the loop as text. Renaming a label in the Flow view also renames it in the effects.

### Outcomes and effects

Use top-level `outcomes` or `labels.outcomes` exclusively. Both use the same markers and CI rules. Only pull request loops can combine outcomes with CI. A fix run inherits the inline changes saved on the CI wait. It runs only its own notifications.

## Priority

Worker slots go first to reattaching attempts, then queued runs ordered by descending `priority`, later authored label lane, and oldest event. A CEL `priority` expression must return a safe integer (`-9007199254740991` to `9007199254740991`), defaulting to `0` on evaluation error:

```cel
item.labels.nodes.exists(label, label.name == "low-priority") ? -1 : 0
```

## Task templates

`{{ expression }}` interpolates any scalar CEL result (convert lists or objects first, such as `{{ item.labels.nodes.map(label, label.name).join(", ") }}`). Schema and type errors block saving; runtime evaluation errors on nullable fields appear in **Needs attention** without blocking other items.

Each child receives the rendered prompt, the agent persona, and fixed instructions requiring foreground checks, pushed work, `COMMENT` reviews, and the `— usine agent: <name>` signature on GitHub prose.

## Check run

A pull request loop with `check` (up to 100 characters, trimmed; rejected on issue and schedule loops) posts one GitHub check run on the triggering pull request's head. The check name is saved with the trigger event so later loop edits do not affect existing runs.

usine creates the check run once the first attempt starts and updates it as the run progresses:

| Run state | Check run |
| --- | --- |
| Attempt running or waiting for CI | **In progress** |
| Closed with a stored [step output](/reference/configuration/agents/#step-outputs) from this loop matching the head commit (from this run or an earlier one) | **Success** |
| Closed without a matching output | **Failure** |
| Canceled after the first attempt started | **Cancelled** |

Retrying a run returns its check run to **In progress**. The check run's **Details** link opens the task page at `USINE_ORIGIN` / `--origin` (or `http://127.0.0.1:<port>`).

Posting check runs requires **Checks: read and write** on the GitHub App installation; with **Checks: read-only**, runs still succeed without a check run while **Needs attention** shows **Check run not posted** (checked again on the next hourly token renewal). CI waits ignore check runs posted by the App so they never block or fail CI waits. With a [personal identity](/guides/use-your-github-login/), usine posts no check run, because GitHub lets only GitHub Apps create them; runs still succeed, and **Needs attention** shows **Check run not posted** with that reason.

## CI policy

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `fix_loop` | qualified loop ID (`project/loop`) | required | Active pull request loop selecting the repository that handles failed checks or merge conflicts. |
| `timeout_seconds` | integer, 1–86400 | required | Maximum CI wait in seconds after the attempt ends. |

usine appends instructions telling the agent to push to the pull request branch and not wait for CI, then harvests the pushed commit and open pull request from the checkout to start the CI wait with `labels.on_green`. See [Connect review and fix loops](/guides/review-fix-loops/).

### Retired CI handoff and CI labels

CI handoff markers and `ci.on_green` are retired. Handoff markers in reports are treated as plain text, and loops with `ci.on_green` (or `ci` without `labels.on_green`) are quarantined until rewritten with `labels.on_green` (see [Stored configuration](/reference/configuration/config/#stored-configuration)). In-flight CI waits from older versions apply their recorded changes and prompt in **Needs attention** (`Labels not applied`) for any missing loop labels.

## Factory streams

The core reserves the `usine.` prefix. Both streams require an `if` condition and default to `backfill: false`.

- `usine.run` uses the closed run's repository. Expressions can read `run`, `repository`, and `subject`. The state is `Succeeded`, `Failed`, `Canceled`, or `HandedOff`. For a handoff, `run.handoff.fixRun` identifies the CI fix run. If an operator selects an outcome for a failed run, the run closes again. A loop that matches both closures receives two events for the same run ID.
- `usine.need` requires a work `repository`. Expressions can read `kind`, `need`, `run` (a run ID or null), and `subject`. A loop in one project receives needs from every project before member filters apply. Each new revision can trigger a run. A need that closes and returns can trigger another run even if its revision stays the same. If the need closes while queued, usine skips the event.

Both streams reuse the original run’s item key for cycle limits, even when the run has no subject.

Set `backfill: true` to include retained run closures or still-open needs, including needs present when watching began. The outbox retains events for 30 days. It keeps older opening events while their needs remain open.

```yaml
trigger: { on: usine.run, if: 'run.state == "Failed"' }
```

A failure in this loop has depth 2, beyond its default `depth` of 1. A separate loop can handle that failure once.

```yaml
trigger: { on: usine.run, depth: 2, if: 'run.loop == "main/diagnose" && run.state == "Failed"' }
```

A plugin observation has depth 0. Each run closure or need adds one to the originating event's depth. A need without a run has depth 1. A CI fix inherits the original depth. The instance setting `max_factory_depth` limits the trigger's depth. The loop's cycle budget still applies.
