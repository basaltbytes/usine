---
title: Expressions
description: The CEL dialect for loop conditions, approvals, priorities, and prompt interpolation, plus stream variables, functions, and examples.
sidebar:
  order: 4
---

Loops use [CEL](https://cel.dev) for trigger conditions, conditional approvals, queue priorities, and prompt interpolation. Conditions and approvals return booleans, priorities return integers, and each `{{ ... }}` interpolation in a prompt returns a scalar. Edit expressions in the Flow view loop drawer (using the unified payload field picker) or via `usine config edit loop <project>/<loop>`.

Before saving a revision, usine type-checks every expression against its stream's variables, rejecting unknown fields, type mismatches, or wrong return types.

## Variables

Expressions can read `repo` and `item`, populated from each stream's payload slice (using GitHub GraphQL field names for issues and pull requests).

### `repo`

In `if` and the `repository` expression, `repo` refers to the source repository when the stream has one. In the prompt, `approval`, and `priority`, it refers to the [work repository](/reference/configuration/loops/#work-repository).

| Field | Type | Description |
| --- | --- | --- |
| `repo.name` | string | Registered `owner/name`. |
| `repo.owner` | string | Repository owner. |
| `repo.url` | string | `https://github.com/<owner>/<name>`. |

### `item` for `on: github.issue`

Fields marked nullable can be `null` on a given item; see [Nullable fields](#nullable-fields).

| Field | Type | Nullable | Description |
| --- | --- | --- | --- |
| `number` | int | | Issue number. |
| `title` | string | | Issue title. |
| `body` | string | | Markdown body. |
| `url` | string | | Canonical GitHub URL. |
| `state` | string | | `OPEN` or `CLOSED`. |
| `stateReason` | string | yes | GitHub state reason (such as `COMPLETED` or `NOT_PLANNED`). |
| `createdAt` | string | | ISO 8601 UTC timestamp (convert with `timestamp()` to compare). |
| `updatedAt` | string | | ISO 8601 UTC timestamp. |
| `closedAt` | string | yes | ISO 8601 UTC timestamp. |
| `author.login` | string | `author` | `author` is null for a deleted account. |
| `issueType.name` | string | `issueType` | `issueType` is null if unset. |
| `milestone.title` | string | `milestone` | `milestone` is null if unset. |
| `labels.totalCount` | int | | Number of labels. |
| `labels.nodes[].name` | string | | All current labels. |
| `labelEvents` | map | | Latest label-addition event per current label with available history. See [Label actors](#label-actors). |
| `labelEvents["name"].actor.login` | string | `actor` | Actor login (GitHub App slug without `[bot]`). |
| `labelEvents["name"].actor.type` | string | `actor` | GitHub actor type (`User`, `Bot`, etc.). |
| `labelEvents["name"].createdAt` | string | | ISO 8601 UTC time of the latest `LabeledEvent`. |
| `assignees.totalCount` | int | | Number of assignees. |
| `assignees.nodes[].login` | string | | First 10 assignees. |
| `comments.totalCount` | int | | Number of comments. |
| `comments.nodes[]` | list | | Last 20 comments: `author.login` (`author` nullable), `body`, `createdAt`. |
| `closedByPullRequestsReferences.totalCount` | int | | Number of closing pull request references. |
| `closedByPullRequestsReferences.nodes[]` | list | | First 10 closing pull requests: `number`, `state`, `isDraft`, `url`. |

### `item` for `on: github.pr`

| Field | Type | Nullable | Description |
| --- | --- | --- | --- |
| `number` | int | | Pull request number. |
| `title` | string | | Pull request title. |
| `body` | string | | Markdown body. |
| `url` | string | | Canonical GitHub URL. |
| `state` | string | | `OPEN`, `CLOSED`, or `MERGED`. |
| `isDraft` | bool | | Whether the pull request is a draft. |
| `merged` | bool | | Whether the pull request is merged. |
| `createdAt` | string | | ISO 8601 UTC timestamp. |
| `updatedAt` | string | | ISO 8601 UTC timestamp. |
| `mergedAt` | string | yes | ISO 8601 UTC timestamp. |
| `author.login` | string | `author` | `author` is null for a deleted account. |
| `baseRefName` | string | | Target branch name. |
| `baseRefOid` | string | yes | Target branch commit SHA (`null` on older stored payloads; check `item.baseRefOid != null`). |
| `headRefName` | string | | Source branch name. |
| `headRefOid` | string | | Head commit SHA (`github.pr` attempts start at this commit). |
| `isCrossRepository` | bool | yes | `true` when the source branch is in a fork (`null` on older stored payloads; check `item.isCrossRepository != null`). |
| `additions` | int | | Added lines. |
| `deletions` | int | | Removed lines. |
| `changedFiles` | int | | Changed file count. |
| `reviewDecision` | string | yes | `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or `null`. |
| `mergeable` | string | | `MERGEABLE`, `CONFLICTING`, or `UNKNOWN` (computed lazily by GitHub). |
| `mergeStateStatus` | string | | GitHub merge state (`CLEAN`, `BLOCKED`, `BEHIND`, `DIRTY`, etc.). |
| `statusCheckRollup.state` | string | `statusCheckRollup` | Combined check state (`SUCCESS`, `FAILURE`, `PENDING`); `statusCheckRollup` is null when no checks exist. |
| `labels.totalCount` | int | | Number of labels. |
| `labels.nodes[].name` | string | | All current labels. |
| `labelEvents` | map | | Latest label-addition event per current label. See [Label actors](#label-actors). |
| `labelEvents["name"].actor.login` | string | `actor` | Actor login (GitHub App slug without `[bot]`). |
| `labelEvents["name"].actor.type` | string | `actor` | GitHub actor type (`User`, `Bot`, etc.). |
| `labelEvents["name"].createdAt` | string | | ISO 8601 UTC time of the latest `LabeledEvent`. |
| `reviewRequests.totalCount` | int | | Number of review requests. |
| `reviewRequests.nodes[].requestedReviewer.login` | string | see below | First 10 review requests (`requestedReviewer` is null for deleted accounts; team requests have `login == null`). |
| `reviews.totalCount` | int | | Number of reviews. |
| `reviews.nodes[]` | list | | Last 20 reviews: `author.login` (`author` nullable), `state`, `body`, `submittedAt` (nullable), `url` (nullable), `commit.oid` (`commit` nullable). |
| `reviewThreads.totalCount` | int | | Number of review threads. |
| `reviewThreads.nodes[]` | list | | First 50 threads: `isResolved`, `isOutdated`, `path`, and `comments` (`totalCount` and first 10 `nodes` with `author.login` and `body`). |
| `comments.totalCount` | int | | Number of comments. |
| `comments.nodes[]` | list | | Last 20 comments: `author.login` (`author` nullable), `body`, `createdAt`. |
| `closingIssuesReferences.totalCount` | int | | Number of closing issue references. |
| `closingIssuesReferences.nodes[]` | list | | First 10 closing issues: `number`, `state`. |

### Label actors

`item.labelEvents["<label>"]` contains the latest addition actor and time for each current label whose history appears within the latest 1,000 `LabeledEvent` entries (up to 10 pages of 100). Check `"<label>" in item.labelEvents` and `actor != null` before reading actor fields. Actor fields affect event deduplication; timestamps do not. Board moves and the label changes that loops declare apply labels as the instance's [GitHub identity](/reference/configuration/settings/#github-identity): the GitHub App's `Bot` actor, or your account with a personal identity.

### Actors and authors with a personal identity

With a [personal identity](/guides/use-your-github-login/), usine acts on GitHub as your account. Its label changes have your login as a `User` actor, and the agents' pull requests, comments, and reviews have you as their author. A condition that reads `labelEvents[...].actor` or an `author` field matches usine's own changes as well as yours: `actor.type != "User"` is always false for a label that usine set, and `author.login != "octocat"` is false for an agent's comment. usine logs the loops whose `if` condition reads actors or authors at startup and after each configuration change, and an approval expression that reads them always requires approval (see [Approval](/reference/configuration/loops/#approval)).

### `item` for `on: schedule`

| Field | Type | Description |
| --- | --- | --- |
| `item.tick.scheduledAt` | string | Scheduled instant in UTC (for example, `2026-10-19T07:00:00.000Z`). |
| `item.tick.scheduledAtLocal` | string | Same instant in the trigger's time zone (`2026-10-19T09:00:00.000+02:00[Europe/Paris]`). |
| `item.tick.cron` | string | Trigger's `cron` expression. |
| `item.tick.tz` | string | Trigger's `tz` IANA time zone. |

## Nullable fields

When a nullable field is `null`:

- Direct comparisons evaluate to `false` (for example, `item.reviewDecision == "APPROVED"` is `false` when null).
- Compare with `null` (`item.milestone != null`) before reading nested fields; dereferencing a null object directly fails evaluation.
- Optional chaining (`.?`) yields an empty optional instead of failing: `item.?milestone.?title.orValue("none")` returns `"none"` when `milestone` is null. Note that a present null scalar still counts as present for `.?`, and field names after `.?` are not statically type-checked, so prefer `!= null` in `if` conditions.
- `has(item.milestone)` is `true` even when `milestone` is null; test `!= null` instead.

```cel
item.milestone != null && item.milestone.title == "v1"
```

In prompts, `{{ item.milestone != null ? item.milestone.title : "no milestone" }}` and `{{ item.?milestone.?title.orValue("no milestone") }}` handle null safely.

## Evaluation failures

Runtime evaluation failures never modify stored configuration:

- **Issue or pull request `if` (or unreadable labels)**: opens no run for that loop on that item, displays an entry in **Needs attention**, and lets other loops and items continue. Affected items re-evaluate after an item change, restart, or configuration update.
- **Schedule `if`**: fails that repository's tick and retries on the next tick.
- **Approval expression**: defaults to requiring approval and logs a warning.
- **Prompt `{{ ... }}` interpolation**: see [Task templates](/reference/configuration/loops/#task-templates).

## Language

Expressions use standard CEL with [optional values](#optional-values) enabled and only the variables documented above.

### Operators

- Comparison: `==`, `!=`, `<`, `<=`, `>`, `>=` (`int` and `double` compare directly).
- Logic: `&&`, `||`, `!`, and ternary `condition ? a : b`.
- Arithmetic and concatenation: `+`, `-`, `*`, `/`, `%` (`+` concatenates strings and lists).
- Membership: `value in list`.
- Literals: integers, doubles, `"..."` / `'...'` strings, `true`, `false`, `null`, homogeneous lists `[...]`, and maps `{...}`.

### Macros

| Macro | Result | Example |
| --- | --- | --- |
| `list.exists(x, predicate)` | bool | `item.labels.nodes.exists(label, label.name == "ready")` |
| `list.all(x, predicate)` | bool | `item.reviewThreads.nodes.all(t, t.isResolved)` |
| `list.exists_one(x, predicate)` | bool | `item.assignees.nodes.exists_one(a, a.login == "octocat")` |
| `list.filter(x, predicate)` | list | `item.reviews.nodes.filter(r, r.state == "COMMENTED")` |
| `list.map(x, expression)` | list | `item.labels.nodes.map(label, label.name)` |
| `list.map(x, predicate, expression)` | list | `item.reviews.nodes.map(r, r.state == "COMMENTED", r.body)` |
| `has(object.field)` | bool | `false` if `object` is null; see [Nullable fields](#nullable-fields). |
| `cel.bind(name, value, expression)` | any | `cel.bind(n, size(item.labels.nodes), n > 0 && n < 5)` |

### Functions

| Function | Description |
| --- | --- |
| `size(x)`, `x.size()` | Length of a string, list, or map. |
| `s.contains(t)`, `s.startsWith(t)`, `s.endsWith(t)` | Substring checks. |
| `s.matches(re)` | JavaScript `RegExp` match (inline flags like `(?i)` are unsupported; use `lowerAscii()` or character classes). |
| `s.lowerAscii()`, `s.upperAscii()`, `s.trim()` | Case conversion and whitespace trimming. |
| `s.indexOf(t)`, `s.lastIndexOf(t)`, `s.substring(start, end)` | Zero-based string indexing and slicing. |
| `s.split(separator)` | Split string into a list. |
| `list.join()`, `list.join(separator)` | Join a list of strings. |
| `string(x)`, `int(x)`, `uint(x)`, `double(x)`, `bool(x)`, `bytes(x)`, `dyn(x)` | Type conversions. |
| `type(x)` | Runtime type of a value. |
| `timestamp(s)` | Parse an ISO 8601 timestamp string. |
| `duration(s)` | Parse a duration string (such as `"72h"`, `"30m"`, or `"1h30m"`). |
| `t.getFullYear()`, `t.getMonth()`, `t.getDate()`, `t.getDayOfMonth()`, `t.getDayOfWeek()`, `t.getDayOfYear()`, `t.getHours()`, `t.getMinutes()`, `t.getSeconds()`, `t.getMilliseconds()` | Timestamp parts in UTC or an optional IANA time zone (`getMonth`/`getDayOfMonth` are 0-based; `getDate` is 1-based; Sunday is `0`). |
| `d.getHours()`, `d.getMinutes()`, `d.getSeconds()`, `d.getMilliseconds()` | Duration parts. |

Subtracting two timestamps yields a duration. No function reads the current wall-clock time; schedule loops can read `item.tick.scheduledAt`.

### Optional values

| Syntax | Result |
| --- | --- |
| `object.?field` | Field value, or empty optional if `object` is null or lacks the field. |
| `map.?key`, `map[?key]` | Value at `key`, or empty optional if absent. |
| `list[?index]` | Element at `index`, or empty optional if out of range (`item.labels.nodes[?0].?name.orValue("none")`). |
| `o.orValue(fallback)` | Value of `o`, or `fallback` (must match type) if empty. |
| `o.or(other)` | `o` if present, otherwise `other`. |
| `o.hasValue()` | `true` if `o` contains a value. |
| `o.value()` | Value of `o` (fails evaluation if empty). |
| `optional.of(x)`, `optional.none()` | Construct a present or empty optional. |

End optional chains with `orValue(...)` or `hasValue()` so `if` returns `bool` and interpolations return a scalar.

## Label declarations

At load time, usine scans string literals compared against `item.labels` names and warns for any label not declared in the loop's project.

## Examples

For label matching, prefer declarative `trigger.label` and `trigger.without` (see [Trigger](/reference/configuration/loops/#trigger)) and keep other state checks in `if`.

Open issue with no open closing pull request (paired with `trigger.label: ready-for-agent`):

```cel
item.state == "OPEN" &&
!item.closedByPullRequestsReferences.nodes.exists(pr, pr.state == "OPEN")
```

Require approval unless a human `User` applied `ready-for-agent`:

```cel
item.labelEvents["ready-for-agent"].actor.type != "User"
```

Open, non-draft pull request ready for review (paired with `trigger.label: ready-for-review` and `trigger.without: [review-passed, ready-to-merge]`):

```cel
item.state == "OPEN" && !item.isDraft
```

Open, non-draft pull request with merge conflicts (paired with `trigger.label: ready-to-merge`):

```cel
item.state == "OPEN" && !item.isDraft && item.mergeable == "CONFLICTING"
```

Schedule condition that skips weekends in the trigger's time zone:

```cel
timestamp(item.tick.scheduledAt).getDayOfWeek(item.tick.tz) != 0 &&
timestamp(item.tick.scheduledAt).getDayOfWeek(item.tick.tz) != 6
```

Prompt interpolation example:

```text
Pull request #{{ item.number }} is marked `ready-to-merge`, but branch `{{ item.headRefName }}` conflicts with `{{ item.baseRefName }}`.
```

## Priority expressions

[`priority`](/reference/configuration/loops/#priority) accepts an integer or a CEL expression returning `int`:

```cel
item.labels.nodes.exists(l, l.name == "low-priority") ? -1 : 0
```

Higher values schedule first (default `0`; ties break by lane rank, then event age).
