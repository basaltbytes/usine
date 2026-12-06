---
title: Answer an agent question or blocker
description: Respond on GitHub and release work suppressed by an agent outcome.
---

Resolve an agent's question or blocker so its loop can process the item again.

## Prerequisites

- A question or blocker entry in **Needs attention**
- Write access to the GitHub issue or pull request
- Project operator access or a higher role

## Procedure

1. Open the entry in **Needs attention** to read the agent's question or blocker and open the linked GitHub comment and failed attempt. If GitHub refused a declared [label change](/reference/configuration/loops/#label-changes) for the question or blocker, update the labels on GitHub manually.
2. Reply on the GitHub issue or pull request with your decision, or resolve the reported blocker.
3. Select **Mark answered** (for a question) or **Mark resolved** (for a blocker) once ready. Select **Retry** instead if you want the existing run to start another attempt with the same prompt.

## Check the result

Confirm that the **Needs attention** entry clears. Marking a question answered or blocker resolved triggers a fresh check of the item so an active loop can open a new run.

Agents signal questions and blockers with `[usine:question]` or `[usine:blocked]` in their final report (markers quoted inside sentences or fenced code blocks are ignored). That outcome suppresses automatic re-triggering on the unchanged item state until either a later GitHub update changes the item or you mark it resolved.

When a Claude Code, Codex, or Pi session hits a subscription or API-key rate limit, usine records a provider-capacity refusal rather than a blocker and retries automatically after the provider's reset time (or on a backoff schedule; see [Provider capacity waits](/guides/retry-a-run/#provider-capacity-waits)). Exhausted API billing quotas do not reset and fail for operator attention instead.
