import { CommitSha } from "@usine/core/repository";
import { Schema } from "effect";

/** The GraphQL fields of a pull request's state, head, branch tip, and mergeability. */
export const PULL_REQUEST_HEAD_FIELDS = "state headRefOid headRef { target { oid } } mergeable";

/** The schema fields that decode `PULL_REQUEST_HEAD_FIELDS`. */
export const PullRequestHeadFields = {
  state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
  headRefOid: CommitSha,
  // GitHub's schema makes both `headRef` and its `target` nullable.
  headRef: Schema.NullOr(
    Schema.Struct({ target: Schema.NullOr(Schema.Struct({ oid: CommitSha })) }),
  ),
  mergeable: Schema.Literals(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
};
const PullRequestHead = Schema.Struct(PullRequestHeadFields);
type PullRequestHead = typeof PullRequestHead.Type;

/** Returns the pull request's state in usine's terms. */
export const pullRequestState = ({ state }: Pick<PullRequestHead, "state">) =>
  state === "OPEN" ? "open" : state === "MERGED" ? "merged" : "closed";

/** Returns whether GitHub can merge the pull request, or `unknown` while GitHub computes it. */
export const mergeability = ({ mergeable }: Pick<PullRequestHead, "mergeable">) =>
  mergeable === "MERGEABLE" ? "mergeable" : mergeable === "CONFLICTING" ? "conflicting" : "unknown";

/**
 * Returns the commit at the tip of the head branch, which runs ahead of `headRefOid` until GitHub
 * catches up with a push, or `headRefOid` when the branch no longer exists.
 */
export const branchHead = (pr: Pick<PullRequestHead, "headRef" | "headRefOid">): CommitSha =>
  pr.headRef?.target?.oid ?? pr.headRefOid;

/**
 * Returns a rollup state in usine's terms: `success`, `failure` for `FAILURE` or `ERROR`, `pending`
 * for any other state such as `PENDING` or `EXPECTED`, or `none` when no check has reported.
 */
export const checksState = (
  state: string | undefined,
): "none" | "pending" | "success" | "failure" => {
  switch (state) {
    case undefined:
      return "none";
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    default:
      return "pending";
  }
};
