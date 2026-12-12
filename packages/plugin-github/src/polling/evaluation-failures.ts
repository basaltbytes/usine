import { GitHubItemNumber } from "@usine/github/item";
import { LoopEvaluationFailure } from "@usine/plugin/source";
import {
  ChangedIssue,
  type ChangedItem,
  ChangedPullRequest,
  ContentHash,
} from "@usine/github/polling";
import { type Brand, Option, Schema } from "effect";

/**
 * An Item whose latest evaluation failed for at least one Loop. The poll cursor keeps it until the
 * Item is evaluated again, and the first poll of a new process retries it; the intake reports the
 * failures themselves.
 */
export class FailingItem extends Schema.Class<
  FailingItem,
  Brand.Brand<"@usine/plugin-github/polling/evaluation-failures/FailingItem">
>("@usine/plugin-github/FailingItem")({
  stream: Schema.Literals(["issue", "pr"]),
  number: GitHubItemNumber,
  updatedAt: Schema.DateTimeUtcFromString,
  contentHash: ContentHash,
  failures: Schema.NonEmptyArray(LoopEvaluationFailure),
}) {}

/** Returns the detection entry that fetches an Item the poll cursor kept again. */
export const changedItem = (
  kept: Pick<FailingItem, "stream" | "number" | "updatedAt">,
): ChangedItem =>
  kept.stream === "issue"
    ? ChangedIssue.make({ number: kept.number, updatedAt: kept.updatedAt })
    : ChangedPullRequest.make({ number: kept.number, updatedAt: kept.updatedAt });

/** Returns the failing Item that an evaluation leaves, or `None` if every Loop evaluated. */
export const failingItem = (
  item: ChangedItem,
  contentHash: ContentHash,
  failures: ReadonlyArray<LoopEvaluationFailure>,
): Option.Option<FailingItem> => {
  const [first, ...rest] = failures;
  return first === undefined
    ? Option.none()
    : Option.some(
        FailingItem.make({
          stream: item._tag === "ChangedIssue" ? "issue" : "pr",
          number: GitHubItemNumber.make(item.number),
          updatedAt: item.updatedAt,
          contentHash,
          failures: [first, ...rest],
        }),
      );
};
