import { BoundEffect, GITHUB_LABELS } from "./effect.ts";
import {
  Array as Arr,
  type Brand,
  Effect,
  Match,
  Option,
  Result,
  Schema,
  SchemaTransformation,
} from "effect";
import { AgentFailure, InfraFailure } from "./attempt/failure.ts";
import { PullRequestNumber } from "./item.ts";
import { jsonKey } from "./json-key.ts";
import { LoopName } from "./loop.ts";
import { RunId } from "./run/id.ts";
import { canonicalRepositoryName, CommitSha, RepositoryName } from "./repository.ts";

/** GitHub's ID of a workflow run, shared by all attempts on the same head. */
export const WorkflowRunId = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("WorkflowRunId"),
);
export type WorkflowRunId = typeof WorkflowRunId.Type;

/** A request to repeat a GitHub Actions run on its original commit. */
export class WorkflowRerun extends Schema.Class<
  WorkflowRerun,
  Brand.Brand<"@usine/core/ci/WorkflowRerun">
>("WorkflowRerun")({
  repository: RepositoryName,
  workflowRunId: WorkflowRunId,
  failedOnly: Schema.Boolean,
}) {}

export class WorkflowRunFacts extends Schema.Class<
  WorkflowRunFacts,
  Brand.Brand<"@usine/core/ci/WorkflowRunFacts">
>("WorkflowRunFacts")({
  repository: RepositoryName,
  workflowRunId: WorkflowRunId,
  head: CommitSha,
  attempt: Schema.Int.check(Schema.isGreaterThan(0)),
  completed: Schema.Boolean,
  scope: Schema.Literals(["pull_request", "default_branch", "other"]),
}) {}

export class WorkflowRerunRefusedError extends Schema.TaggedError<
  WorkflowRerunRefusedError,
  Brand.Brand<"@usine/core/ci/WorkflowRerunRefusedError">
>("@usine/core/WorkflowRerunRefusedError")("WorkflowRerunRefusedError", {
  workflowRunId: WorkflowRunId,
  head: CommitSha,
  reason: Schema.Literals(["mismatch", "out_of_scope", "unfinished", "limit"]),
}) {}

export const rerunEligibility = (
  { repository, workflowRunId }: WorkflowRerun,
  run: WorkflowRunFacts,
): Result.Result<CommitSha, WorkflowRerunRefusedError> => {
  const refuse = (reason: WorkflowRerunRefusedError["reason"]) =>
    Result.fail(WorkflowRerunRefusedError.make({ workflowRunId, head: run.head, reason }));
  if (
    run.workflowRunId !== workflowRunId ||
    canonicalRepositoryName(run.repository) !== canonicalRepositoryName(repository)
  )
    return refuse("mismatch");
  if (run.scope === "other") return refuse("out_of_scope");
  if (!run.completed) return refuse("unfinished");
  if (run.attempt >= 3) return refuse("limit");
  return Result.succeed(run.head);
};

const Labels = Schema.Array(Schema.NonEmptyString).check(Schema.isUnique());

/** Labels to change on one item in the run's repository after CI passes. */
class CiLabelMutation extends Schema.Class<
  CiLabelMutation,
  Brand.Brand<"@usine/core/ci/CiLabelMutation">
>("CiLabelMutation")({
  item: PullRequestNumber,
  add: Labels,
  remove: Labels,
}) {}

const greenEffect = Schema.Union([BoundEffect, CiLabelMutation]).pipe(
  Schema.decodeTo(
    Schema.toType(BoundEffect),
    SchemaTransformation.transform<BoundEffect, BoundEffect | CiLabelMutation>({
      decode: (value) =>
        "effect" in value
          ? value
          : BoundEffect.make({ effect: GITHUB_LABELS, target: Option.none(), args: { ...value } }),
      encode: (value) => value,
    }),
  ),
);
export const distinctEffects = (effects: ReadonlyArray<BoundEffect>) =>
  Arr.dedupeWith(effects, (a, b) => jsonKey([a.effect, a.args]) === jsonKey([b.effect, b.args]));

/** The CI requirement configured on a loop and saved when its event matches. */
export class CiPolicy extends Schema.Class<CiPolicy, Brand.Brand<"@usine/core/ci/CiPolicy">>(
  "CiPolicy",
)({
  fixLoop: LoopName,
  timeoutSeconds: Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(86400)),
}) {}

/**
 * Why a CI wait lacks the label changes of a Loop: `unconfigured` when the Loop wasn't configured
 * when the Attempt ended, and `unrecorded` for a wait that an earlier version recorded, which read
 * the Loop's `ci.on_green` only when CI passed. An `unbound` wait lacks an effect that couldn't bind.
 */
export const CiMissingReason = Schema.Literals(["unconfigured", "unrecorded", "unbound"]);
export type CiMissingReason = typeof CiMissingReason.Type;

/**
 * Whether the label changes of a CI wait include those of every Loop whose changes it carries:
 * `recorded` when they do, or the `CiMissingReason` that they don't.
 */
export const CiLoopLabels = Schema.Literals(["recorded", ...CiMissingReason.literals]);
export type CiLoopLabels = typeof CiLoopLabels.Type;

/** The Loop whose `labels.on_green` changes a CI wait lacks, and why. */
export class CiMissingLoopLabels extends Schema.Class<
  CiMissingLoopLabels,
  Brand.Brand<"@usine/core/ci/CiMissingLoopLabels">
>("CiMissingLoopLabels")({
  loop: LoopName,
  reason: CiMissingReason,
}) {}

/**
 * A CI wait as the run records it: the pull request and pushed head that usine harvested from the
 * checkout, the fix loop and deadline of the loop's CI policy, and the label changes to apply when
 * CI on the head passes.
 */
export class CiHandoff extends Schema.Class<CiHandoff, Brand.Brand<"@usine/core/ci/CiHandoff">>(
  "CiHandoff",
)({
  pullRequest: PullRequestNumber,
  head: CommitSha,
  ...CiPolicy.fields,
  onGreen: Schema.Array(greenEffect),
  loopLabels: CiLoopLabels.pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed<CiLoopLabels>("unrecorded")),
  ),
  /**
   * The Loop whose label changes the wait lacks when `loopLabels` isn't `recorded`: `None` for the
   * Run's Loop, or the Loop of an earlier Run in the CI fix chain whose wait already lacked them.
   */
  missingLabelsOf: Schema.OptionFromOptionalKey(LoopName).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
}) {}

/**
 * Returns the Loop whose label changes the CI wait `handoff` of a Run of `loop` lacks, and why, or
 * `None` when the wait has them all.
 */
export const missingLoopLabels = (
  handoff: CiHandoff,
  loop: LoopName,
): Option.Option<CiMissingLoopLabels> =>
  handoff.loopLabels === "recorded"
    ? Option.none()
    : Option.some(
        CiMissingLoopLabels.make({
          loop: Option.getOrElse(handoff.missingLabelsOf, () => loop),
          reason: handoff.loopLabels,
        }),
      );

/** CI passed for the recorded head. */
export class CiPassed extends Schema.TaggedClass<
  CiPassed,
  Brand.Brand<"@usine/core/ci/CiPassed">
>()("CiPassed", {}) {}

/**
 * CI passed for the recorded head, but the wait lacked the label changes of the Run's Loop, so the
 * pull request may lack the labels that move it on. The operator applies them.
 */
export class CiPassedWithoutLabels extends Schema.TaggedClass<
  CiPassedWithoutLabels,
  Brand.Brand<"@usine/core/ci/CiPassedWithoutLabels">
>()("CiPassedWithoutLabels", {
  /** An operator-facing explanation of which label changes usine didn't apply. */
  message: Schema.NonEmptyString,
}) {}

/** CI failed without an admitted fix. */
export class CiFailed extends Schema.TaggedClass<
  CiFailed,
  Brand.Brand<"@usine/core/ci/CiFailed">
>()("CiFailed", {
  message: Schema.NonEmptyString,
}) {}

/** CI remained pending past its deadline because infrastructure did not finish. */
export class CiTimedOut extends Schema.TaggedClass<
  CiTimedOut,
  Brand.Brand<"@usine/core/ci/CiTimedOut">
>()("CiTimedOut", {
  message: Schema.NonEmptyString,
}) {}

/**
 * A workflow run on the recorded head failed or was canceled although none of its jobs failed,
 * so CI never ran in full, or a run failed while GitHub reported the checks as green or pending, or
 * a run was still going at the deadline with a failed or canceled job. The operator reruns the named
 * workflow runs.
 */
export class CiIncomplete extends Schema.TaggedClass<
  CiIncomplete,
  Brand.Brand<"@usine/core/ci/CiIncomplete">
>()("CiIncomplete", {
  workflowRunIds: Schema.Array(WorkflowRunId),
  message: Schema.NonEmptyString,
  /** Whether GitHub canceled each of the workflow runs or one of its jobs. */
  canceled: Schema.Boolean,
}) {}

/** Failed CI accepted by a fix run. */
export class CiHandedOff extends Schema.TaggedClass<
  CiHandedOff,
  Brand.Brand<"@usine/core/ci/CiHandedOff">
>()("CiHandedOff", {
  reason: Schema.NonEmptyString,
  fixRunId: RunId,
}) {}

/** A different head replaced the recorded push. */
export class CiSuperseded extends Schema.TaggedClass<
  CiSuperseded,
  Brand.Brand<"@usine/core/ci/CiSuperseded">
>()("CiSuperseded", {
  head: CommitSha,
}) {}

/** A person closed the pull request without merging it before CI on the recorded head passed. */
export class CiPullRequestClosed extends Schema.TaggedClass<
  CiPullRequestClosed,
  Brand.Brand<"@usine/core/ci/CiPullRequestClosed">
>()("CiPullRequestClosed", {
  pullRequest: PullRequestNumber,
}) {}

/** A terminal observation of the recorded head's CI. */
export const CiResolution = Schema.Union([
  CiPassed,
  CiPassedWithoutLabels,
  CiFailed,
  CiTimedOut,
  CiIncomplete,
  CiHandedOff,
  CiSuperseded,
  CiPullRequestClosed,
]);
export type CiResolution = typeof CiResolution.Type;

/** Origin has no open pull request that the checkout's branch or HEAD heads. */
export class PullRequestNotFound extends Schema.TaggedClass<
  PullRequestNotFound,
  Brand.Brand<"@usine/core/ci/PullRequestNotFound">
>()("PullRequestNotFound", {
  /** The checkout's branch, or `None` for a detached checkout. */
  branch: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  head: CommitSha,
}) {}

/** The pull request at the checkout's HEAD comes from a repository other than the Run's. */
export class RepositoryMismatch extends Schema.TaggedClass<
  RepositoryMismatch,
  Brand.Brand<"@usine/core/ci/RepositoryMismatch">
>()("RepositoryMismatch", {
  pullRequest: PullRequestNumber,
  /** The pull request's head repository, or `None` if it was deleted. */
  headRepository: Schema.OptionFromOptionalKey(RepositoryName),
}) {}

/** The pull request's branch on origin doesn't point at the checkout's HEAD. */
export class BranchNotAtHead extends Schema.TaggedClass<
  BranchNotAtHead,
  Brand.Brand<"@usine/core/ci/BranchNotAtHead">
>()("BranchNotAtHead", {
  branch: Schema.NonEmptyString,
  /** The branch's commit on origin, or `None` if origin has no such branch. */
  branchHead: Schema.OptionFromOptionalKey(CommitSha),
  head: CommitSha,
}) {}

/**
 * The checkout's HEAD wasn't the head that the agent's CI handoff named. Versions with a CI
 * handoff recorded it; the schema decodes their results.
 */
export class HeadMismatch extends Schema.TaggedClass<
  HeadMismatch,
  Brand.Brand<"@usine/core/ci/HeadMismatch">
>()("HeadMismatch", {
  pullRequest: PullRequestNumber,
  /** The head that the handoff named. */
  handedOff: CommitSha,
  head: CommitSha,
}) {}

/**
 * The pull request that the agent's CI handoff named was closed or merged. Versions with a CI
 * handoff recorded it; the schema decodes their results.
 */
export class PullRequestNotOpen extends Schema.TaggedClass<
  PullRequestNotOpen,
  Brand.Brand<"@usine/core/ci/PullRequestNotOpen">
>()("PullRequestNotOpen", {
  pullRequest: PullRequestNumber,
  /** The pull request's state on GitHub, such as `closed`. */
  state: Schema.NonEmptyString,
}) {}

/** A GitHub API read failed after retries or returned invalid output after retries. */
export class GitHubReadFailed extends Schema.TaggedClass<
  GitHubReadFailed,
  Brand.Brand<"@usine/core/ci/GitHubReadFailed">
>()("GitHubReadFailed", {
  message: Schema.NonEmptyString,
  /** The failed read's error; absent from reasons recorded before it was kept. */
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/** A `git` read of the checkout or of origin failed or returned invalid output. */
export class GitReadFailed extends Schema.TaggedClass<
  GitReadFailed,
  Brand.Brand<"@usine/core/ci/GitReadFailed">
>()("GitReadFailed", {
  message: Schema.NonEmptyString,
  cause: Schema.Defect(),
}) {}

/** The `git` and GitHub reads that verify the pull request didn't finish within `seconds` on the last try. */
export class VerificationTimedOut extends Schema.TaggedClass<
  VerificationTimedOut,
  Brand.Brand<"@usine/core/ci/VerificationTimedOut">
>()("VerificationTimedOut", {
  seconds: Schema.Int.check(Schema.isGreaterThan(0)),
}) {}

/** The reason harvesting couldn't verify the pull request that CI waits on. */
export const UnverifiedHandoff = Schema.Union([
  PullRequestNotFound,
  RepositoryMismatch,
  BranchNotAtHead,
  GitHubReadFailed,
  GitReadFailed,
  VerificationTimedOut,
  HeadMismatch,
  PullRequestNotOpen,
]);
export type UnverifiedHandoff = typeof UnverifiedHandoff.Type;

/** Returns an operator-facing sentence fragment that explains `reason`. */
export const describeUnverifiedHandoff = (reason: UnverifiedHandoff): string =>
  Match.valueTags(reason, {
    PullRequestNotFound: ({ branch, head }) =>
      Option.isSome(branch)
        ? `no open pull request has branch ${branch.value} as its head`
        : `no open pull request has the checkout's HEAD ${head} as its head`,
    RepositoryMismatch: ({ pullRequest, headRepository }) =>
      `pull request #${pullRequest} comes from ${Option.getOrElse(headRepository, () => "a deleted repository")}, not from the Run's repository`,
    BranchNotAtHead: ({ branch, branchHead, head }) =>
      Option.match(branchHead, {
        onNone: () => `branch ${branch} isn't on origin`,
        onSome: (commit) =>
          `branch ${branch} is at ${commit} on origin, not at the checkout's HEAD ${head}`,
      }),
    GitHubReadFailed: ({ message }) => `GitHub couldn't be read: ${message}`,
    GitReadFailed: ({ message }) => `git couldn't read the checkout or origin: ${message}`,
    VerificationTimedOut: ({ seconds }) =>
      `the git and GitHub reads didn't finish within ${seconds} seconds`,
    HeadMismatch: ({ pullRequest, handedOff, head }) =>
      `the handoff named head ${handedOff} for pull request #${pullRequest}, but the checkout's HEAD was ${head}`,
    PullRequestNotOpen: ({ pullRequest, state }) => `pull request #${pullRequest} was ${state}`,
  });

const decodeStartingHead = Schema.decodeUnknownOption(Schema.Struct({ headRefOid: CommitSha }));

/**
 * Returns the head of the pull request that started the Run, from its trigger `payload`, or `None`
 * for a Run that a pull request didn't start.
 */
export const startingHead = (payload: Schema.Json): Option.Option<CommitSha> =>
  Option.map(decodeStartingHead(payload), ({ headRefOid }) => headRefOid);

/**
 * Returns the Attempt failure for a session that ended as a success while the checkout's branch
 * isn't on origin, or `None` for any other `reason`. Also returns `None` if the checkout is still
 * at the head of the pull request that started the Run, from its trigger `payload`: the report's
 * outcome then decides the Run.
 */
export const unpushedBranchFailure = (
  reason: UnverifiedHandoff,
  payload: Schema.Json,
): Option.Option<InfraFailure> =>
  reason._tag === "BranchNotAtHead" &&
  Option.isNone(reason.branchHead) &&
  !Option.contains(startingHead(payload), reason.head)
    ? Option.some(
        InfraFailure.make({
          message: "The agent session ended without pushing its branch.",
          cause: reason,
          branchUnpushed: true,
        }),
      )
    : Option.none();

const isReadFailure = Schema.is(
  Schema.Union([GitHubReadFailed, GitReadFailed, VerificationTimedOut]),
);

/**
 * Returns the Attempt failure for `reason`. A failed or timed-out `git` or GitHub read is an
 * `InfraFailure` that only the operator can retry, because the agent finished its work. The other
 * reasons are agent mistakes that a new Attempt would repeat, so they're `AgentFailure`s.
 */
export const unverifiedHandoffFailure = (
  reason: UnverifiedHandoff,
): AgentFailure | InfraFailure => {
  const message = `CI can't wait on the pushed pull request: ${describeUnverifiedHandoff(reason)}`;
  return isReadFailure(reason)
    ? InfraFailure.make({ message, cause: reason, agentFinished: true })
    : AgentFailure.make({ message });
};
