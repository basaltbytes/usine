import { Duration, Effect, Option, Schema } from "effect";
import { CommitSha } from "../repository.ts";
import { everyFailure, type HarvestCommand, type ReadError, readGitHub } from "./github-read.ts";
import type { HarvestSpec } from "./harvest.ts";
import { PullRequest } from "./result.ts";

/** The time limit for all reads of one check, retries included. */
const CHECK_BUDGET = Duration.seconds(30);

/** Decodes the pull request that started the Run, as GitHub reported it at the trigger. */
const decodeStart = Schema.decodeUnknownOption(
  Schema.Struct({
    url: Schema.URLFromString,
    headRefOid: CommitSha,
    baseRefName: Schema.NonEmptyString,
    baseRefOid: Schema.optionalKey(CommitSha),
  }),
);

const decodeCommits = Schema.decodeUnknownEffect(Schema.Array(Schema.NonEmptyArray(CommitSha)));

/** Decodes lines of space-separated commit IDs. */
const decodeCommitLines = (output: string) =>
  decodeCommits(output === "" ? [] : output.split("\n").map((line) => line.split(" ")));

/** The parents of each commit that a head has and the base branch lacks, oldest commit first. */
type AheadOfBase = ReadonlyMap<CommitSha, ReadonlyArray<CommitSha>>;

/**
 * Returns the base branch commits that the pushed head merged, oldest first, or none unless every
 * commit added since `start` is a merge of one. A parent that `pushed` doesn't list is on the base
 * branch, because the pushed head contains it.
 */
const mergedFromBase = (
  start: CommitSha,
  started: AheadOfBase,
  pushed: AheadOfBase,
): ReadonlyArray<CommitSha> => {
  const added = [...pushed].flatMap(([sha, parents]) => (started.has(sha) ? [] : [parents]));
  // A rebased or reset branch no longer contains the head that the Run started on.
  if (!added.some((parents) => parents.includes(start))) return [];
  const merged = added.map((parents) =>
    parents.length > 1 ? parents.filter((parent) => parent !== start && !pushed.has(parent)) : [],
  );
  return merged.some((parents) => parents.length === 0) ? [] : merged.flat();
};

/**
 * Sets `mergedBase` on the pull request that started the Run, if the Run added only merges of
 * commits that were the head of its base branch. Never fails: changes nothing if GitHub can't be
 * read.
 */
// Stryker disable next-line StringLiteral: The span name only labels traces of the check.
export const withMergedBase = Effect.fn("StepResult.withMergedBase")(function* <
  E extends ReadError,
>(spec: HarvestSpec, run: HarvestCommand<E>, pullRequests: ReadonlyArray<PullRequest>) {
  const attempt = { attemptId: spec.attemptId, repository: spec.repository };
  yield* Effect.annotateCurrentSpan(attempt);
  const skipped = (reason: string, fields: Readonly<Record<string, Schema.Json>> = {}) =>
    Effect.logInfo("Skipped the check for a base branch merge", {
      ...attempt,
      ...fields,
      reason,
    }).pipe(Effect.as(pullRequests));

  const trigger = decodeStart(spec.payload);
  if (Option.isNone(trigger))
    return yield* skipped("The trigger payload has no valid pull request head and base branch");
  const { url, headRefOid: start, baseRefName, baseRefOid } = trigger.value;
  const target = pullRequests.find((pr) => pr.url.href === url.href);
  if (target === undefined || Option.isNone(target.head))
    return yield* skipped("The Run pushed to another pull request than the one that started it", {
      startedBy: url.href,
      pullRequests: pullRequests.map(({ number }) => number),
    });
  const head = target.head.value;
  if (head === start) return yield* skipped("The Run pushed no new head", { head });

  const fields = { ...attempt, pullRequest: target.number, head, start, baseRefName };
  const read = (args: ReadonlyArray<string>, what: string) =>
    readGitHub(spec, run, ["api", ...args], decodeCommitLines, what, everyFailure);
  const base = encodeURIComponent(baseRefName);
  const aheadOfBase = (commit: CommitSha) =>
    read(
      [
        `repos/${spec.repository}/compare/${base}...${commit}?per_page=100`,
        "--paginate",
        "--jq",
        '.commits[] | [.sha, .parents[].sha] | join(" ")',
      ],
      `the comparison of ${baseRefName} with ${commit}`,
    ).pipe(
      Effect.map(
        (commits): AheadOfBase => new Map(commits.map(([sha, ...parents]) => [sha, parents])),
      ),
    );
  // The base branch can contain a commit that was never its head, such as a merged side branch.
  const baseHeads = read(
    [
      `repos/${spec.repository}/activity?ref=refs%2Fheads%2F${base}&per_page=100`,
      "--jq",
      '.[] | [.before, .after] | join(" ")',
    ],
    `the last pushes to ${baseRefName}`,
  ).pipe(Effect.map((pushes) => new Set(pushes.flat())));

  const mergedBase = yield* Effect.gen(function* () {
    const started = yield* aheadOfBase(start);
    const pushed = yield* aheadOfBase(head);
    const merged = mergedFromBase(start, started, pushed);
    const unobserved = merged.filter((commit) => commit !== baseRefOid);
    if (unobserved.length > 0) {
      const heads = yield* baseHeads;
      const neverHead = unobserved.filter((commit) => !heads.has(commit));
      if (neverHead.length > 0) {
        yield* Effect.logInfo("The Run merged commits that aren't known heads of the base branch", {
          ...fields,
          commits: neverHead,
        });
        return Option.none<CommitSha>();
      }
    }
    return Option.fromUndefinedOr(merged.at(-1));
  }).pipe(
    Effect.timeout(CHECK_BUDGET),
    Effect.tap((commit) =>
      Effect.logInfo("Checked whether the Run only merged the base branch", {
        ...fields,
        mergedBase: Option.getOrNull(commit),
      }),
    ),
    Effect.catch((error) =>
      Effect.logWarning(
        "Could not check whether the Run only merged the base branch; it gets no refund for a base merge",
        { ...fields, errorTag: error._tag, message: error.message },
      ).pipe(Effect.as(Option.none<CommitSha>())),
    ),
  );
  return pullRequests.map((pr) => (pr === target ? PullRequest.make({ ...pr, mergedBase }) : pr));
});
