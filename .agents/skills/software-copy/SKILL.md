---
name: software-copy
description: Writes and edits in-product software text: UI labels, field hints, error and status messages, empty states, dialogs, tooltips, CLI output, API errors, and UI strings inside issue specs. Enforces fact-first phrasing, short hints, plain non-literary verbs, and zero em dashes. Not for long-form prose, blog posts, marketing copy, emails, or social posts (use content-copy).
---

# Software Copy

Apply these rules to every string the product shows a user or operator: UI labels, field hints and descriptions, status and error messages, empty states, dialogs, tooltips, CLI output, API errors, and UI copy drafted inside issue specs.

For long-form prose, articles, marketing copy, emails, or social posts, use `content-copy`. For READMEs, PR descriptions, changelogs, and release notes, use `public-facing-copy`.

## Workflow

Walk these steps in order for every string you write or review:

1. **Decide whether the string should exist.** For a field hint, check whether the label, input type, and unit already explain the field. If they do, delete the hint.
2. **Strip spec rationale and backend mechanics.** Keep only what the user sees and what they can do. Cut `so ...` consequence clauses and internal system causes.
3. **Rewrite into `[Fact]. [Action if needed].`** State the current state or failure first, then the single next step if one exists.
4. **Replace literary verbs with plain state verbs.** Check every verb whose subject is a file, server, workflow, field, or config object.
5. **Normalize punctuation and empty values.** Remove em dashes and render unset values as `None`.

## Rules

### 1. Fact first, action second

Follow `[Fact]. [Action if needed].` Users scan UI and CLI output to learn what happened and what to change. Consequence clauses (`so that ...`, `so a miscounted range ...`) and backend mechanics bury the answer.

### 2. Short field hints, or none

Keep a field hint to at most one sentence of 15 words or fewer. Omit the hint whenever the label and unit already make the field obvious (for example, `Timeout (seconds)` needs no hint). Extra prose under inputs slows form scanning.

### 3. Never copy spec rationale into UI copy

Issue specs explain why an engineering constraint exists. Users do not need the design argument; they need the rule or limit that applies to their input.

### 4. Plain verbs only; never personify software

Files, servers, fields, tags, and workflows do not have bodies or intentions. Literary verbs hide the concrete condition and force the reader to guess what failed.

- **Banned verbs and phrases:** `lives in`, `ships with`, `holds`, `claims`, `carries`, `reaches`, `sits`, `stands`, `acts on`, `connects by itself`, `takes no new`, `lands`, `speaks to`, `surfaces`, `frames`, `keys`.
- **Use instead:** `is`, `has`, `contains`, `uses`, `matches`, `requires`, `fails`, `is not allowed`, `is ignored`, `is out of range`, `identifies`.

### 5. No em dashes; show empty values as `None`

Never use em dashes (`—`) in UI strings, tooltips, or CLI diagnostics; use periods, commas, colons, or parentheses so strings stay uniform across narrow controls and terminals. Render empty or unset values as `None` instead of `-`, `—`, `N/A`, or explanatory prose.

## Before and After

| Kind | Before | After |
|---|---|---|
| Settings hint | This token lives in your local config so the worker can reach the API by itself. | Stored in local config to authenticate worker requests. |
| Settings hint | Timeout (seconds): Sets how many seconds the server waits before timing out. | *(Omit hint; label and unit already explain the field.)* |
| Status / error | The worker takes no new jobs while draining — wait until active runs finish so state lands cleanly. | Worker is draining. Wait for active runs to finish before queuing new jobs. |
| Status / error | The payload carries no signature, so verification fails loudly because HMAC requires a header. | Missing `X-Signature` header. Sign the request and retry. |
| Empty state | No repositories sit in this workspace yet — add one to get started! | No repositories. Add a repository. |
| Empty state | Assigned reviewer: — | Assigned reviewer: None |
| CLI diagnostic | The `filegroup` `X` claims no file this list still holds. | `filegroup` `X` matches no file. |
| CLI diagnostic | Lines 3-9 fall outside `f`, which holds 5 lines at `abc123`. | Lines 3-9 are out of range: `f` has 5 lines at `abc123`. |
| CLI diagnostic | This build ships: odoo. | Available presets: odoo. |

## Verification

Before finishing, verify every string you added or edited:

- Every field hint is 15 words or fewer, or omitted because the label and unit suffice.
- Every error and status message follows `[Fact]. [Action if needed].` with no `so ...` clause or backend explanation.
- Zero banned literary verbs appear with a software, file, server, or workflow subject.
- Zero em dashes appear anywhere in the copy.
- Empty or unset values render as `None`.
- No engineering rationale was copied from a spec.
