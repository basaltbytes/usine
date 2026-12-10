import type { Source } from "@usine/core/expression";
import type { GitHubIdentityKind } from "@usine/core/github-identity";
import { readsActors } from "@usine/github/identity";
import { IssuePayload } from "@usine/github/polling";
import type { ApprovalNotes, SubscribedLoop } from "@usine/plugin/source";
import { Option, Schema } from "effect";

const LabelHistory = Schema.Struct({ labelEvents: IssuePayload.fields.labelEvents });

/**
 * Returns GitHub's notes on an approval `policy` for an item `payload`. With a personal
 * `identity`, a policy that reads label actors or authors requires approval: usine's label changes
 * and the agents' pull requests, comments, and reviews have the operator as their actor or
 * author, so those fields can't tell them apart. Each label of the payload's label history adds
 * the line that names who set it.
 */
export const gitHubApprovalNotes = (
  identity: GitHubIdentityKind,
  policy: Source,
  payload: Schema.Json,
): ApprovalNotes => ({
  required:
    identity === "personal" && readsActors(policy)
      ? Option.some(
          `Approval required: with a personal identity, label actors and authors can't tell your changes from usine's (${policy})`,
        )
      : Option.none(),
  notes: Option.match(Schema.decodeUnknownOption(LabelHistory)(payload), {
    onNone: () => [],
    onSome: ({ labelEvents }) =>
      Object.entries(labelEvents).map(([label, { actor }]) =>
        actor === null
          ? `Label "${label}" has an unknown actor`
          : `Label "${label}" was set by ${actor.login} (${actor.type})`,
      ),
  }),
});

/** Returns the GitHub source's `approval` handler for the instance's GitHub `identity`. */
export const gitHubApproval =
  (identity: GitHubIdentityKind) =>
  (_loop: SubscribedLoop, policy: Source, payload: Schema.Json): ApprovalNotes =>
    gitHubApprovalNotes(identity, policy, payload);
