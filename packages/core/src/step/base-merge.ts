import { Duration, Effect, Option, Schema } from "effect";
import { CommitSha } from "../repository.ts";
import { retryTransient } from "../retry.ts";
import type { HarvestCommand, HarvestSpec } from "./harvest.ts";

/** The time limit for both comparisons, retries included. */
const COMPARISON_BUDGET = Duration.seconds(30);

/** Decodes the head and base branch of the pull request that started the Run. */
const decodeStart = Schema.decodeUnknownOption(
  Schema.Struct({ headRefOid: CommitSha, baseRefName: Schema.NonEmptyString }),
);

/** Prints each commit of a comparison as its ID and the IDs of its parents. */
const COMMIT_LINES = '.commits[] | [.sha, .parents[].sha] | join(" ")';
const decodeCommits = Schema.decodeUnknownEffect(Schema.Array(Schema.NonEmptyArray(CommitSha)));

/** The parents of each commit that a head has and the base branch lacks, oldest commit first. */
type AheadOfBase = ReadonlyMap<CommitSha, ReadonlyArray<CommitSha>>;

/**
 * Returns the newest base branch commit that the pushed head merged, or `None` unless every commit
 * added since `start` is a merge of a base branch commit. A parent that `pushed` doesn't list is on
 * the base branch, because the pushed head contains it.
 */
const onlyMergedBase = (
  start: CommitSha,
  started: AheadOfBase,
  pushed: AheadOfBase,
): Option.Option<CommitSha> => {
  const added = [...pushed].flatMap(([sha, parents]) => (started.has(sha) ? [] : [parents]));
  // A rebased or reset branch no longer contains the head that the Run started on.
  if (!added.some((parents) => parents.includes(start))) return Option.none();
  const bases = added.map((parents) =>
    parents.length > 1
      ? parents.find((parent) => parent !== start && !pushed.has(parent))
      : undefined,
  );
  return bases.includes(undefined) ? Option.none() : Option.fromUndefinedOr(bases.at(-1));
};

/**
 * Returns the newest base branch commit that `head` merged when the Run added nothing but merges of
 * the base branch to the pull request that started it. Never fails: returns `None` if GitHub can't
 * be read.
 */
// Stryker disable next-line StringLiteral: The span name only labels traces of the comparison.
export const mergedBaseOf = Effect.fn("StepResult.mergedBaseOf")(function* <
  E extends { readonly _tag: string; readonly message: string },
>(spec: HarvestSpec, run: HarvestCommand<E>, head: CommitSha) {
  const fields = { attemptId: spec.attemptId, repository: spec.repository, head };
  yield* Effect.annotateCurrentSpan(fields);
  const started = decodeStart(spec.payload);
  if (Option.isNone(started) || started.value.headRefOid === head) return Option.none<CommitSha>();
  const { headRefOid: start, baseRefName } = started.value;
  const base = encodeURIComponent(baseRefName);
  const aheadOfBase = (commit: CommitSha) =>
    run("gh", [
      "api",
      `repos/${spec.repository}/compare/${base}...${commit}?per_page=100`,
      "--paginate",
      "--jq",
      COMMIT_LINES,
    ]).pipe(
      Effect.flatMap((lines) => decodeCommits(lines.map((line) => line.split(" ")))),
      retryTransient(
        (_error: E | Schema.SchemaError) => true,
        ({ error, retry, delay }) =>
          Effect.logWarning("Could not compare the pull request with its base branch; retrying", {
            ...fields,
            errorTag: error._tag,
            message: error.message,
            retry,
            delayMs: Duration.toMillis(delay),
          }),
      ),
      Effect.map(
        (commits): AheadOfBase => new Map(commits.map(([sha, ...parents]) => [sha, parents])),
      ),
    );
  return yield* Effect.all([aheadOfBase(start), aheadOfBase(head)]).pipe(
    Effect.timeout(COMPARISON_BUDGET),
    Effect.map(([before, after]) => onlyMergedBase(start, before, after)),
    Effect.tap((mergedBase) =>
      Effect.logInfo("Checked whether the Run only merged the base branch", {
        ...fields,
        start,
        baseRefName,
        mergedBase: Option.getOrNull(mergedBase),
      }),
    ),
    Effect.catch((error) =>
      Effect.logWarning(
        "Could not check whether the Run only merged the base branch; its cycle stays charged",
        { ...fields, start, baseRefName, errorTag: error._tag, message: error.message },
      ).pipe(Effect.as(Option.none<CommitSha>())),
    ),
  );
});
