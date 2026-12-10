import type { Source } from "@usine/core/expression";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { gitHubApprovalNotes } from "@usine/github/items";
import type { ApprovalNotes, SubscribedLoop } from "@usine/plugin/source";
import type { Schema } from "effect";

/**
 * Returns the GitHub source's `approval` handler for the instance's identity of `kind`: the notes
 * that an issue's or a pull request's labels add to an approval policy.
 */
export const gitHubApproval =
  (kind: GitHubIdentityKind) =>
  (_loop: SubscribedLoop, policy: Source, payload: Schema.Json): ApprovalNotes =>
    gitHubApprovalNotes(kind, policy, payload);
