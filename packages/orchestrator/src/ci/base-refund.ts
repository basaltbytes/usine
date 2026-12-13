import type { ObservedCheckName } from "@usine/core/check-run";
import { BaseBranchFailsRefund } from "@usine/core/cycle-budget";
import type { CommitSha, RepositoryName } from "@usine/core/repository";
import type { CheckFailureEvidence, FailedCheck, GitHubChecks } from "@usine/github/checks";
import { isRefusal } from "@usine/github/identity";
import type { PayloadSnapshot } from "@usine/github/polling";
import { Array as Arr, Effect, Option } from "effect";
import { repositoryFailureLogFields } from "../repository-failure.ts";

const refundFor = (
  base: CommitSha,
  checks: Arr.NonEmptyReadonlyArray<FailedCheck>,
  failedRuns: ReadonlySet<ObservedCheckName>,
  baseStatuses: ReadonlyArray<FailedCheck>,
) => {
  const failedStatuses = new Set(
    baseStatuses
      .filter(({ commitStatus }) => Option.contains(commitStatus, "failure"))
      .map(({ name }) => name),
  );
  return checks.every(({ name, commitStatus }) =>
    (Option.isSome(commitStatus) ? failedStatuses : failedRuns).has(name),
  )
    ? Option.some(BaseBranchFailsRefund.make({ base, checks: Arr.map(checks, ({ name }) => name) }))
    : Option.none<BaseBranchFailsRefund>();
};

export const baseRefund = Effect.fn("CiMonitor.baseRefund")(function* (
  checks: Pick<GitHubChecks["Service"], "failedCheckNames" | "failedStatuses">,
  repository: RepositoryName,
  head: CommitSha,
  snapshot: PayloadSnapshot,
  evidence: Option.Option<CheckFailureEvidence>,
) {
  yield* Effect.annotateCurrentSpan({ repository, head });
  if (Option.isNone(evidence)) return Option.none<BaseBranchFailsRefund>();
  const jobs = evidence.value.checks;
  if (!Arr.isReadonlyArrayNonEmpty(jobs)) return Option.none<BaseBranchFailsRefund>();
  const base =
    snapshot._tag === "PullRequestSnapshot"
      ? Option.fromNullishOr(snapshot.payload.baseRefOid)
      : Option.none<CommitSha>();
  if (Option.isNone(base)) {
    yield* Effect.logWarning("CI fix charged because the base head is unavailable", {
      repository,
      head,
    });
    return Option.none<BaseBranchFailsRefund>();
  }
  const fields = { repository, head, base: base.value };
  const refund = yield* Effect.gen(function* () {
    const hasRuns = jobs.some(({ commitStatus }) => Option.isNone(commitStatus));
    const failedRuns = hasRuns
      ? yield* checks.failedCheckNames(repository, base.value)
      : new Set<ObservedCheckName>();
    // When no check run failed, the evidence already contains the head's failed statuses.
    const statuses = hasRuns ? (yield* checks.failedStatuses(repository, head)).checks : [];
    const all: Arr.NonEmptyReadonlyArray<FailedCheck> = [...jobs, ...statuses];
    const baseStatuses = all.some(({ commitStatus }) => Option.isSome(commitStatus))
      ? (yield* checks.failedStatuses(repository, base.value)).checks
      : [];
    return refundFor(base.value, all, failedRuns, baseStatuses);
  }).pipe(
    Effect.catchIf(isRefusal, (error) =>
      Effect.logWarning(
        "CI fix charged because the base checks are unreadable or GitHub refused commit statuses",
        {
          ...fields,
          ...repositoryFailureLogFields(error),
        },
      ).pipe(Effect.as(Option.none<BaseBranchFailsRefund>())),
    ),
  );
  yield* Effect.logInfo("Compared CI failures with the base head", {
    ...fields,
    jobs: evidence.value.jobs,
    refund: Option.isSome(refund),
  });
  return refund;
});

export const baseRefundNote = (refund: Option.Option<BaseBranchFailsRefund>) =>
  Option.match(refund, {
    onNone: () => "",
    onSome: ({ base, checks }) =>
      `\nThese checks also fail on the base branch at ${base}: ${checks.join(", ")}.`,
  });
