import type { HostToolSet } from "@usine/agents/runtime";
import type {
  AttemptRecovery,
  RecoveredLeftovers,
  RecoverySink,
} from "@usine/core/attempt/salvage";
import { Agent } from "@usine/core/agent";
import { BrainSpec } from "@usine/core/agent/brain";
import { HarnessModels } from "@usine/core/agent/capability";
import { ChildSessionBudget } from "@usine/core/agent/session";
import { AttemptTask, AttemptId, type StopReason } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { AttemptFailure } from "@usine/core/attempt/failure";
import { RepositoryTrust } from "@usine/core/attempt/trust";
import { LoopName, LoopPermissions } from "@usine/core/loop";
import { SalvagePushed, SalvageRef } from "@usine/core/attempt/salvage";
import { RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { RunId, type Run } from "@usine/core/run";
import {
  ContainerImage,
  ContainerLimits,
  ExecutorOperation,
  MachineId,
  MachineProvider,
  MachineStarts,
  MachineState,
  MachineUnavailableReason,
  WorkerCapability,
  WorkerName,
  WorkerKind,
  WriterAccount,
  WriterLogin,
} from "@usine/core/worker";
import { StepCompletion } from "@usine/core/step/result";
import { type Brand, Context, Effect, Option, type Result, Schema, Scope } from "effect";
import { EXE_DEV_BOT_LOGIN } from "./exe-dev/model.ts";
import type { ReattachmentRetry } from "./reattachment.ts";
import { RedactedString } from "./redacted-string.ts";

export {
  ExecutorOperation,
  MachineStarts,
  MachineState,
  MachineUnavailableReason,
  WorkerCapability,
} from "@usine/core/worker";

/**
 * Returns the GitHub login that an Attempt on a worker kind writes as: the identity's own writer,
 * except on exe.dev, whose integration bot writes. Provisioned workers use the SSH kind.
 */
export const writerLoginFor = (kind: WorkerKind, writer: WriterLogin): WriterLogin => {
  switch (kind) {
    case "local":
    case "ssh":
    case "cloudflare":
      return writer;
    case "exe.dev":
      return EXE_DEV_BOT_LOGIN;
  }
};

/** What a Worker's harness checks finished before a check of its preflight failed. */
export class HarnessProgress extends Schema.Class<
  HarnessProgress,
  Brand.Brand<"@usine/executor/executor/HarnessProgress">
>("@usine/executor/HarnessProgress")({
  /**
   * The brains that passed, in the order of the checks. The check asked for the models of each
   * one's provider, so a provider without an entry in `models` has a list that couldn't be read.
   */
  passed: Schema.Array(BrainSpec),
  /**
   * The brains of decision sessions whose provider's models the check asked for, with or without a
   * list in `models`.
   */
  decisions: Schema.Array(BrainSpec),
  /**
   * The brain whose check failed. The brains after it weren't checked. `None` if another check
   * failed, or if a deadline stopped the checks.
   */
  failed: Schema.Option(BrainSpec),
  /** The lists that the harnesses of `passed` and `decisions` gave, as in `PreflightReport`. */
  models: Schema.Array(HarnessModels),
}) {}

/** `None` if the preflight finished no harness check, or asked no harness for its models. */
const progress = Schema.Option(HarnessProgress).pipe(
  Schema.withConstructorDefault(Effect.succeedNone),
);

export class ExecutorOperationError extends Schema.TaggedError<
  ExecutorOperationError,
  Brand.Brand<"@usine/executor/executor/ExecutorOperationError">
>("@usine/executor/ExecutorOperationError")("ExecutorOperationError", {
  /** `cleanup` includes removing a checkout, its credential, or credentials left by an earlier process. */
  operation: ExecutorOperation,
  /** An operator-facing summary without the Worker name. Not part of the contract; branch on `operation`. */
  message: Schema.NonEmptyString,
  progress,
  /** The underlying failure, for example an `Error` with the command's stderr, or a timeout. */
  cause: Schema.Defect(),
}) {}

/**
 * `refused` if a retry gets the same result: the installation doesn't cover the repository,
 * lacks a permission, or is suspended, or an exe.dev Worker has no integration for it.
 * `unreachable` if a retry can succeed: a GitHub outage or rate limit, or no response from a
 * Gateway or exe.dev command.
 */
export const CredentialUnavailableReason = Schema.Literals(["refused", "unreachable"]);
export type CredentialUnavailableReason = typeof CredentialUnavailableReason.Type;

export class CredentialUnavailableError extends Schema.TaggedError<
  CredentialUnavailableError,
  Brand.Brand<"@usine/executor/executor/CredentialUnavailableError">
>("@usine/executor/CredentialUnavailableError")("CredentialUnavailableError", {
  repository: RepositoryName,
  reason: CredentialUnavailableReason,
  /** An operator-facing summary, including GitHub's reason for a refusal. */
  message: Schema.NonEmptyString,
  /** The underlying failure, for example the GitHub API error from minting the token. */
  cause: Schema.Defect(),
}) {}

/** The error when preflight finds a Worker capability missing or incompatible. */
export class WorkerCapabilityError extends Schema.TaggedError<
  WorkerCapabilityError,
  Brand.Brand<"@usine/executor/executor/WorkerCapabilityError">
>("@usine/executor/WorkerCapabilityError")("WorkerCapabilityError", {
  worker: WorkerName,
  /**
   * - `machine`: the machine or VM is absent, stopped, or unreachable, or its Worker directory
   *   isn't writable.
   * - `toolchain`: Git or a brain's harness doesn't run.
   * - `memory`: less than 1.5 GiB per concurrent Attempt, no swap for more than one, or memory
   *   not reported.
   * - `disk`: the machine has less free disk space than its threshold, or a command of the
   *   executor ran out of disk space.
   * - `harness-login`: a brain's harness isn't logged in.
   * - `credentials`: an exe.dev integration isn't ready, or the Worker kind can't issue a
   *   read-only credential for a `permissions: read` Loop.
   * - `gateway`: the Gateway doesn't respond or isn't reachable from the machine.
   * - `container`: the machine's Docker doesn't respond to the SSH user, the SSH user can use
   *   Docker's socket without the `docker` CLI, the Attempt image can't be pulled, its user ID
   *   differs from the SSH user's, it can't run the harness of an Attempt that prepares, or the
   *   filesystem of the Attempts' `/tmp` runs no programs.
   * - `provider`: a provisioned Worker's provider refuses its token, or its image, SSH key,
   *   network, server type, or location doesn't exist there.
   */
  capability: WorkerCapability,
  /**
   * The Attempt image, if a check of what it contains refused it: the machine can't run it, its
   * user can't write the checkouts, or the harness of an Attempt that prepares is missing or
   * unsupported in it. Another machine of the Worker refuses it too. `None` for any other failure,
   * such as an image that can't be pulled, and for a harness that a preflight found missing, which
   * is `toolchain`.
   */
  refusedImage: Schema.Option(ContainerImage).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  progress,
  message: Schema.NonEmptyString,
  /** The observed value, for example unrecognized `git --version` output or the harness readiness report. */
  cause: Schema.Defect(),
}) {}

/**
 * The error when a provisioned Worker can't create a machine for an Attempt. The Run keeps
 * waiting, and the scheduler tries again later; it isn't an Attempt failure.
 */
export class MachineUnavailableError extends Schema.TaggedError<
  MachineUnavailableError,
  Brand.Brand<"@usine/executor/executor/MachineUnavailableError">
>("@usine/executor/MachineUnavailableError")("MachineUnavailableError", {
  worker: WorkerName,
  provider: MachineProvider,
  reason: MachineUnavailableReason,
  /**
   * What the provider answered about an existing machine: it doesn't have it (`gone`), the machine
   * ended (`ended`), or it refuses the token (`refused`). `unknown` if a later request can succeed.
   * A gateway before the provider's API can also cause `gone`, so confirm it with the provider's
   * listing before you delete or stop protecting the machine.
   */
  finding: Schema.Literals(["gone", "ended", "refused", "unknown"]).pipe(
    Schema.withConstructorDefault(Effect.succeed("unknown")),
  ),
  /** An operator-facing summary with the provider's own message. Contains no token. */
  message: Schema.NonEmptyString,
}) {}

export const ExecutorError = Schema.Union([
  ExecutorOperationError,
  CredentialUnavailableError,
  WorkerCapabilityError,
]);
export type ExecutorError = typeof ExecutorError.Type;

/** Returns what the harness checks finished before `error`, if they finished any. */
export const progressOf = (error: ExecutorError): Option.Option<HarnessProgress> =>
  error._tag === "CredentialUnavailableError" ? Option.none() : error.progress;

/**
 * When a preflight downloads the Attempt image of a Worker that runs Attempts in containers.
 *
 * - `pull`: the preflight pulls the image, so the machine gets a tag that moved in the registry.
 * - `defer`: the preflight checks the image that the machine has. A machine without the image
 *   checks with a manifest request that the registry has it, skips the checks that run the image,
 *   and the report names the image in `missingImage`. A configuration save uses it, so the save
 *   doesn't wait for a download.
 */
export type PreflightImage = "pull" | "defer";

/** The outcome of a preflight that found every capability that Attempts need. */
export interface PreflightReport {
  /**
   * Why the Worker runs Attempts without a capability that keeps them apart, such as an SSH
   * Worker whose machine has no Docker. `None` if it has every such capability.
   */
  readonly degraded: Option.Option<string>;
  /**
   * When the brains are checked instead, if the preflight had no machine or Attempt image to
   * check them on: a provisioned Worker checks them on its first machine each day, and a `pull`
   * preflight checks them for a Worker with a `missingImage`. `None` if the preflight checked
   * them.
   */
  readonly deferred: Option.Option<string>;
  /**
   * The Attempt image that a `defer` preflight found missing on the machine. The preflight checked
   * the machine, but not the image's user, the shared caches, the container limits that Podman
   * enforces, or the brains: a `pull` preflight downloads the image and checks them before the
   * Worker takes Attempts. `None` if the preflight checked the image, or the Worker runs no
   * containers.
   */
  readonly missingImage: Option.Option<ContainerImage>;
  /**
   * The limits of each Attempt container, the ones `usine.yaml` sets and the ones derived from
   * the machine. `None` if the Worker runs no containers or the preflight checked no machine.
   */
  readonly containerLimits: Option.Option<ContainerLimits>;
  /**
   * What the preflight found missing that Attempts run without, for operators, such as a kernel
   * log that the SSH user can't read, which leaves out-of-memory kills without process names.
   */
  readonly findings: ReadonlyArray<string>;
  /**
   * Why the Worker's Gateway needs an upgrade to match the orchestrator, for operators, such as a
   * Gateway from before protocol path prefixes, whose older prefixes Attempts use instead. `None`
   * if the Worker has no Gateway or its Gateway matches.
   */
  readonly gatewayUpgrade: Option.Option<string>;
  /**
   * The models that the harnesses of the checked brains offer, one list per harness and provider.
   * A harness that keeps no list, such as Pi, or whose list couldn't be read has none.
   */
  readonly models: ReadonlyArray<HarnessModels>;
}

/** The report of a Worker that runs Attempts as designed, without containers. */
export const fullPreflight: PreflightReport = {
  degraded: Option.none(),
  deferred: Option.none(),
  missingImage: Option.none(),
  containerLimits: Option.none(),
  findings: [],
  gatewayUpgrade: Option.none(),
  models: [],
};

/** Logs each preflight failure at error level. */
export const logPreflightFailure = <A, R>(
  effect: Effect.Effect<A, ExecutorError, R>,
): Effect.Effect<A, ExecutorError, R> =>
  Effect.tapError(effect, (error) =>
    Schema.is(WorkerCapabilityError)(error)
      ? Effect.logError("Worker preflight failed", {
          error: error._tag,
          message: error.message,
          worker: error.worker,
          capability: error.capability,
        })
      : Effect.logError("Worker preflight failed", {
          error: error._tag,
          message: error.message,
        }),
  );

/** Binds only the tools in the durable spec, in the server process. */
export const AttemptTools = Context.Reference<
  (spec: AttemptChannel.RunSpec) => Effect.Effect<HostToolSet>
>("@usine/executor/AttemptTools", {
  defaultValue: () => () => Effect.die("Missing server tool provider"),
});

export class CheckoutRequest extends Schema.Class<
  CheckoutRequest,
  Brand.Brand<"@usine/executor/executor/CheckoutRequest">
>("@usine/executor/CheckoutRequest")({
  /** The checkout directory name, and the key for `cancel`, `intervene`, `isLive`, and `outcome`. */
  attemptId: AttemptId,
  worker: WorkerName,
  tools: AttemptChannel.RunSpec.fields.tools,
  toolBudget: AttemptChannel.RunSpec.fields.toolBudget,
  toolStream: AttemptChannel.RunSpec.fields.toolStream,
  /** The only repository the Attempt's credential can access. */
  repository: RepositoryName,
  /** The Loop of the Attempt's Run, shown in a `read` checkout's pre-push hook message. */
  loop: LoopName,
  /**
   * The Attempt's access to `repository`. With `read`, the credential can't push, a
   * pre-push hook explains rejected pushes, and an unsuccessful Attempt's checkout is removed
   * without salvage. A Worker kind that can't issue such a credential fails `prepare` with a
   * `credentials` capability error.
   */
  permissions: LoopPermissions,
  /** The revision to fetch, resolved to a commit during preparation and stored as the RunSpec's `baseCommit`. */
  revision: RepositoryRevision,
  /** The payload of the event that triggered the Run, included as JSON in the parent's prompt. */
  payload: Schema.Json,
  /** The parent's task text, after Loop interpolation or operator amendment. */
  task: AttemptTask,
  /**
   * The Agent whose persona and name go in the parent's prompt and whose brain runs the
   * children. Preparation verifies the brain on the Worker.
   */
  agent: Agent,
  /** The maximum child sessions per Attempt. One more fails the Attempt with `ChildSessionBudgetFailure`. */
  maxChildren: ChildSessionBudget,
  /** The maximum minutes of Attempt execution, excluding preparation and cleanup, or `None` for no limit. */
  maxAttemptMinutes: Schema.Option(Schema.Int.check(Schema.isGreaterThan(0))),
  /** The maximum tokens consumed by the parent and all children, or `None` for no limit. Holds don't pause it. */
  maxAttemptTokens: Schema.Option(Schema.Int.check(Schema.isGreaterThan(0))),
  /**
   * The minutes an idle child that answered waits for its background work to start a turn, or
   * `None` for no limit; copied into the RunSpec.
   */
  maxBackgroundWaitMinutes: Schema.Option(Schema.Int.check(Schema.isGreaterThan(0))).pipe(
    Schema.withConstructorDefault(Effect.succeed(Option.none<number>())),
  ),
  /**
   * The minutes that a later reattachment of the Attempt is tried again, or `None` for no limit;
   * copied into the RunSpec, which a reattachment reads instead of this field.
   */
  maxReattachMinutes: Schema.Option(Schema.Int.check(Schema.isGreaterThan(0))).pipe(
    Schema.withConstructorDefault(Effect.succeed(Option.none<number>())),
  ),
  /** Whether children may keep working on usage credits; copied into the RunSpec. */
  allowUsageCredits: Schema.Boolean.pipe(Schema.withConstructorDefault(Effect.succeed(false))),
  /**
   * Whether the children load the repository's own configuration; copied into the RunSpec, which a
   * reattachment reads instead of this field.
   */
  repositoryTrust: Schema.Option(RepositoryTrust).pipe(
    Schema.withConstructorDefault(Effect.succeed(Option.none<RepositoryTrust>())),
  ),
  /** The ref that unfinished work is pushed to if the Attempt doesn't succeed. */
  salvageRef: SalvageRef,
  /** The previous Attempt's pushed salvage, checked out instead of `revision`. */
  resume: Schema.Option(SalvagePushed),
  /**
   * Whether the parent task is still live after an orchestrator restart. If true, preparation
   * reuses the existing checkout and launch reattaches to the parent.
   */
  reattach: Schema.Boolean.pipe(Schema.withConstructorDefault(Effect.succeed(false))),
  /**
   * The GitHub login the Attempt writes as, copied into the RunSpec's `botLogin`; harvesting
   * collects comments by this author. If `None`, harvesting asks GitHub for the credential's login.
   */
  writerLogin: Schema.Option(WriterLogin).pipe(
    Schema.withConstructorDefault(Effect.succeed(Option.none<WriterLogin>())),
  ),
  /**
   * Whether the Run's Loop has a CI policy, copied into the RunSpec. If true, harvesting a
   * success verifies the pull request of the checkout's branch on origin.
   */
  requiresCi: Schema.Boolean,
  /**
   * The author and committer of every commit that the Attempt's parent and children make. Their
   * environment sets it, so no git config on the Worker's machine applies.
   */
  commitAuthor: WriterAccount,
}) {}

export const WorktreePath = Schema.NonEmptyString.pipe(Schema.brand("WorktreePath"));
export type WorktreePath = typeof WorktreePath.Type;

/** A serializable checkout location and RunSpec, without credentials or live resources. */
export class AttemptWorkspace extends Schema.Class<
  AttemptWorkspace,
  Brand.Brand<"@usine/executor/executor/AttemptWorkspace">
>("@usine/executor/AttemptWorkspace")({
  worker: WorkerName,
  /** The request's fields plus the commit that `revision` resolved to. */
  spec: AttemptChannel.RunSpec,
  /** The checkout path on the Worker's machine, where the children run. */
  worktree: WorktreePath,
}) {}

/**
 * An Attempt prepared in the caller's scope and valid only within it. Closing that scope stops
 * any active session, removes the checkout, and releases credentials, whether or not `launch`
 * ran. The checkout stays on disk while the parent task stays live for a reattachment or isn't
 * confirmed stopped.
 */
export interface PreparedAttempt {
  readonly workspace: AttemptWorkspace;
  /**
   * Runs the Attempt once, writing channel activity to `io`, and releases its resources before
   * returning. Cleanup failures are logged without changing the result. Fails with an
   * infrastructure `AttemptFailure` if called again or after release.
   */
  readonly launch: (io: AttemptChannel.Sink) => Effect.Effect<StepCompletion, AttemptFailure>;
}

export class WorkerCredential extends Schema.Class<
  WorkerCredential,
  Brand.Brand<"@usine/executor/executor/WorkerCredential">
>("@usine/executor/WorkerCredential")({
  /**
   * The token for git and gh, never written inside the checkout. Wiped when the Attempt's scope
   * closes; `Redacted.value` then throws. Wiping revokes nothing on GitHub: an App token expires
   * within the hour, and a personal identity's token, the operator's own, stays valid.
   */
  value: RedactedString,
  /** A new credential is requested when five minutes or less remain. */
  expiresAt: Schema.DateTimeUtc,
  /**
   * The git HTTPS user name that goes with the token: `x-access-token` for a GitHub App token, the
   * account's login for a user's token.
   */
  username: Schema.NonEmptyString.pipe(
    Schema.withConstructorDefault(Effect.succeed("x-access-token")),
  ),
}) {}

/** The Worker that an Attempt's credential is issued for. */
export interface CredentialWorker {
  readonly name: WorkerName;
  /** The executor's kind; provisioned Workers have the `ssh` kind. */
  readonly kind: WorkerKind;
}

export class CodeHost extends Context.Service<
  CodeHost,
  {
    readonly cloneUrl: (repository: RepositoryName) => string;
    readonly webUrl: (repository: RepositoryName) => string;
    /**
     * Returns a credential for `repository` only, with `permissions` (`read` can't push), for an
     * Attempt on `worker`. The local and SSH executors call it during `prepare` and again before
     * each expiry until the Attempt's resources are released; a failed renewal is logged and
     * retried after 30 seconds.
     */
    readonly credential: (
      repository: RepositoryName,
      attemptId: AttemptId,
      permissions: LoopPermissions,
      worker: CredentialWorker,
    ) => Effect.Effect<WorkerCredential, CredentialUnavailableError>;
  }
>()("@usine/executor/executor/CodeHost") {}

/** The service that prepares checkouts, runs Attempts on a Worker, and releases their resources. */
export class Executor extends Context.Service<
  Executor,
  {
    /**
     * Reconciles the checkout of an Attempt that no Run reattaches, recording its salvage before
     * releasing any work, even if `isLive` returns true. First stops the parent task if durable
     * storage marks it live; if the task can't be confirmed stopped, fails with a `cancel`
     * `ExecutorOperationError` and leaves the checkout. For an open Attempt whose parent task
     * failed before the orchestrator stopped, first records the comments it posted on the Run's
     * Item. `commitAuthor` returns the author and committer of the salvage commit, like
     * `CheckoutRequest.commitAuthor`. It runs only before a salvage, and its failure leaves the
     * checkout. Returns `gone` if neither the Attempt's machine nor its checkout is left.
     */
    readonly recover: <E, A>(
      attempt: AttemptRecovery,
      record: RecoverySink<E>,
      commitAuthor: Effect.Effect<WriterAccount, A>,
    ) => Effect.Effect<RecoveredLeftovers, E | A | ExecutorError>;
    /** The orchestrator doesn't start if a configured Worker has a different kind. */
    readonly kind: WorkerKind;
    /**
     * Returns whether the parent task is still running, or reported success before its checkout
     * was harvested. If true, the orchestrator reattaches after a restart.
     */
    readonly isLive: (attemptId: AttemptId) => Effect.Effect<boolean, AttemptFailure>;
    /**
     * Returns the result a finished parent task stored before an orchestrator restart: the
     * harvested result or the parent's failure. Returns `None` if nothing is stored or `isLive` is
     * true.
     */
    readonly outcome: (
      attemptId: AttemptId,
    ) => Effect.Effect<
      Option.Option<Result.Result<StepCompletion, AttemptFailure>>,
      AttemptFailure
    >;
    /**
     * Verifies Git, enough memory for `maxConcurrentAttempts` concurrent Attempts, and each brain
     * in `brains`. Never installs tools or logs in. An SSH Worker pulls its Attempt image when
     * `image` is `pull`, the default. For each of `decisions`, the brains of the Agents' decision
     * sessions, the report also has the models of its provider. A failure to list those never fails
     * the preflight.
     */
    readonly preflight: (
      worker: WorkerName,
      brains: ReadonlyArray<BrainSpec>,
      maxConcurrentAttempts: number,
      image?: PreflightImage,
      decisions?: ReadonlyArray<BrainSpec>,
    ) => Effect.Effect<PreflightReport, ExecutorError>;
    /**
     * Verifies the Agent's brain, then acquires the checkout and credential in the caller's scope.
     * Clone, fetch, and lock waits are interruptible; on failure, releases everything acquired so
     * far. `attemptId` must be new unless `reattach` is set.
     *
     * A reattachment that fails for a temporary reason is tried again as `retry` says, without a
     * limit by default. A missing checkout or a refused access fails it at once, and a limit that
     * passes interrupts a try that still runs.
     */
    readonly prepare: (
      request: CheckoutRequest,
      retry?: ReattachmentRetry,
    ) => Effect.Effect<PreparedAttempt, ExecutorError, Scope.Scope>;
    /**
     * Returns the `maxReattachMinutes` that the Attempt started with, for the `retry` of its
     * reattachment.
     */
    readonly maxReattachMinutes: (
      attemptId: AttemptId,
    ) => Effect.Effect<Option.Option<number>, ExecutorError>;
    /**
     * Stops preparation and releases partial resources, or cancels the live parent task with a
     * grace period before forced termination, including one not reattached after a restart.
     * `reason` is why the engine stops the task, which the executor logs. Fails if the parent task
     * can't be confirmed stopped. A canceled Attempt can't launch.
     *
     * An Attempt whose launch ended without a confirmed stop keeps its checkout on disk. Once a
     * later call confirms the stop, it salvages and removes that checkout, as `recover` does, and
     * logs a failure without failing.
     */
    readonly cancel: (
      attemptId: AttemptId,
      reason: StopReason,
    ) => Effect.Effect<void, ExecutorError>;
    /** Sends an operator intervention to the Attempt's live session. */
    readonly intervene: (
      attemptId: AttemptId,
      intervention: AttemptChannel.Intervention,
    ) => Effect.Effect<void, AttemptFailure>;
    /**
     * Removes the files on the Workers that no Attempt holds or can use, such as the Codex home
     * of an Attempt without a checkout on an SSH Worker, which a crash or a failed cleanup left.
     * Run it after startup recovery, which keeps the checkouts of Attempts that a Run may
     * reattach. Never fails; logs what it couldn't remove.
     */
    readonly sweep: Effect.Effect<void>;
  }
>()("@usine/executor/executor") {}

/** The executor's hold on one provisioned machine, which `WorkerMachines.release` ends. */
export const MachineHold = Schema.NonEmptyString.pipe(Schema.brand("MachineHold"));
export type MachineHold = typeof MachineHold.Type;

/** The machine preflight of a provisioned Worker's first machine each day. */
export class MachineCheck extends Schema.Class<
  MachineCheck,
  Brand.Brand<"@usine/executor/executor/MachineCheck">
>("@usine/executor/MachineCheck")({
  brains: Schema.Array(BrainSpec),
  /** The decision brains whose providers' models the check read, as in `Executor.preflight`. */
  decisions: Schema.Array(BrainSpec).pipe(Schema.withConstructorDefault(Effect.succeed([]))),
  /**
   * The limits of each Attempt container that the Worker's machines get until the next check,
   * or `None` if the machine has no Docker.
   */
  containerLimits: Schema.Option(ContainerLimits),
  /** The machine's preflight findings, as in `PreflightReport`. */
  findings: Schema.Array(Schema.String),
  /** Why the Worker's Gateway needs an upgrade, as in `PreflightReport`. */
  gatewayUpgrade: Schema.Option(Schema.String),
  /** The models that the harnesses offer on the machine, as in `PreflightReport`. */
  models: Schema.Array(HarnessModels),
}) {}

/** A machine that a provisioned Worker created for an Attempt and holds until `release`. */
export class MachineGrant extends Schema.Class<
  MachineGrant,
  Brand.Brand<"@usine/executor/executor/MachineGrant">
>("@usine/executor/MachineGrant")({
  hold: MachineHold,
  id: MachineId,
  worker: WorkerName,
  provider: MachineProvider,
  /** The check that this machine got as the Worker's first each day, or `None` if it got none. */
  checked: Schema.Option(MachineCheck),
}) {}

/** A machine in flight on a provisioned Worker. */
export class MachineStatus extends Schema.Class<
  MachineStatus,
  Brand.Brand<"@usine/executor/executor/MachineStatus">
>("@usine/executor/MachineStatus")({
  worker: WorkerName,
  provider: MachineProvider,
  state: MachineState,
  /** `None` until the provider accepts the creation. */
  id: Schema.Option(MachineId),
  /** The Run the machine was created for, or `None` for a machine found after a restart. */
  runId: Schema.Option(RunId),
  attemptId: Schema.Option(AttemptId),
  /** When the creation started, or when the provider created a machine found after a restart. */
  since: Schema.DateTimeUtc,
  /** Assigned attempts, or zero when an older provider record has no count. */
  attempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
    Schema.withConstructorDefault(Effect.succeed(0)),
  ),
}) {}

/**
 * The provisioned workers' machines, with optional bounded reuse. Only the SSH executor provides it.
 */
export class WorkerMachines extends Context.Service<
  WorkerMachines,
  {
    /** Returns whether `worker` uses provisioned machines. */
    readonly provisions: (worker: WorkerName) => Effect.Effect<boolean>;
    /**
     * Reuses an eligible idle machine or creates one on `worker` for the persisted `attemptId`, labeled with the instance,
     * Worker, Run, and Attempt, and waits until it answers over SSH. The first machine after the configured
     * check interval also gets the preflight checks of `brains`, whose failure is a `WorkerCapabilityError`.
     * A provider that refuses the creation request itself, which a retry repeats, also fails with one,
     * and so does a machine that refuses the Attempt image, with `refusedImage`.
     * Call only before preparing the Attempt. A retry first deletes machines from its earlier failed creation.
     * Reused machines always get preflight. On failure or interruption, deletes the machine.
     */
    readonly create: (
      worker: WorkerName,
      run: Pick<Run, "id" | "loop">,
      attemptId: AttemptId,
      brains: ReadonlyArray<BrainSpec>,
      decisions?: ReadonlyArray<BrainSpec>,
    ) => Effect.Effect<MachineGrant, MachineUnavailableError | WorkerCapabilityError>;
    /**
     * Holds the machine of `attemptId`, an Attempt from before a restart on `worker`, until
     * `release`, so that no `sweep` deletes it. Doesn't ask the provider: the Attempt's preparation
     * or recovery looks the machine up. Returns `None` if `worker` isn't provisioned or the
     * Attempt's connection can't be read.
     */
    readonly adopt: (
      worker: WorkerName,
      attemptId: AttemptId,
    ) => Effect.Effect<Option.Option<MachineHold>>;
    /** Resets an eligible machine for reuse, or deletes it. Retained checkouts prevent both. Failed deletion is retried by `sweep`. */
    readonly release: (hold: MachineHold) => Effect.Effect<void>;
    /**
     * Lists each provisioned Worker's machines at its provider and deletes those that no
     * Attempt or creation in this process holds. Run it after startup recovery, which adopts or
     * reconciles the machines of earlier Attempts.
     */
    readonly sweep: Effect.Effect<void>;
    /** The machines in flight, oldest first. */
    readonly machines: Effect.Effect<ReadonlyArray<MachineStatus>>;
    /** Persisted counts of acknowledged provider creations, including failed preflights. */
    readonly starts: Effect.Effect<ReadonlyArray<MachineStarts>>;
  }
>()("@usine/executor/executor/WorkerMachines") {}

export { hostLoginLockLayer } from "./host-login-lock.ts";

export {
  type Reattachment,
  type ReattachmentError,
  type ReattachmentLimit,
  type ReattachmentLimitPassed,
  type ReattachmentRetry,
  reattaching,
  retryReattachment,
} from "./reattachment.ts";

export type { AttemptConnections } from "./attempt-connections.ts";
