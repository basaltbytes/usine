import type { ObservedCheckName } from "@usine/core/check-run";
import { BaseBranchFailsRefund } from "@usine/core/cycle-budget";
import type { CommitSha, RepositoryName } from "@usine/core/repository";
import type { CheckFailureEvidence, GitHubChecks } from "@usine/github/checks";
import { isRefusal } from "@usine/github/identity";
import type { PayloadSnapshot } from "@usine/github/polling";
import { Array as Arr, Effect, Option } from "effect";
import { repositoryFailureLogFields } from "../repository-failure.ts";

const refundFor = (
  base: CommitSha,
  checks: Arr.NonEmptyReadonlyArray<ObservedCheckName>,
  failures: ReadonlySet<ObservedCheckName>,
) =>
  checks.every((job) => failures.has(job))
    ? Option.some(BaseBranchFailsRefund.make({ base, checks }))
    : Option.none<BaseBranchFailsRefund>();

export const baseRefund = Effect.fn("CiMonitor.baseRefund")(function* (
  checks: Pick<GitHubChecks["Service"], "failedCheckNames">,
  repository: RepositoryName,
  head: CommitSha,
  snapshot: PayloadSnapshot,
  evidence: Option.Option<CheckFailureEvidence>,
) {
  yield* Effect.annotateCurrentSpan({ repository, head });
  if (Option.isNone(evidence)) return Option.none<BaseBranchFailsRefund>();
  const jobs = evidence.value.jobs;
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
  const failed = yield* checks.failedCheckNames(repository, base.value).pipe(
    Effect.catchIf(isRefusal, (error) =>
      Effect.logWarning("CI fix charged because the base checks are unreadable", {
        ...fields,
        ...repositoryFailureLogFields(error),
      }).pipe(Effect.as(new Set<ObservedCheckName>())),
    ),
  );
  const refund = refundFor(base.value, jobs, failed);
  yield* Effect.logInfo("Compared CI failures with the base head", {
    ...fields,
    jobs,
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
