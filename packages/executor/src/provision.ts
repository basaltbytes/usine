import type { AttemptFailure } from "@usine/core/attempt/failure";
import * as AttemptChannel from "@usine/core/attempt/channel";
import {
  type AttemptRecovery,
  type AttemptSalvage,
  SalvagePushed,
} from "@usine/core/attempt/salvage";
import { RepositoryName, CommitSha, safeSegment } from "@usine/core/repository";
import { Data, DateTime, Deferred, Effect, Exit, Option, Ref, Result, Schema } from "effect";
import {
  ExecutorOperationError,
  AttemptWorkspace,
  WorktreePath,
  type CheckoutRequest,
} from "./executor.ts";
import { PRE_PUSH_HOOKS_DIRECTORY, prePushHook } from "./pre-push-hook.ts";
import { failureMessage, salvageWorktree } from "./salvage.ts";

const CACHE_DIRECTORY_SUFFIX = ".git";

// Git keeps refs/worktree private to each linked worktree and removes them with it.
const BASE_COMMIT_REF = "refs/worktree/usine-base";

// Remote-tracking refs are shared by every worktree of the cache.
const REMOTE_TRACKING_REFSPEC = "+refs/heads/*:refs/remotes/origin/*";

/** Returns the bare cache directory name for `repository` under `repos/`. */
export const cacheDirectoryName = (repository: RepositoryName): string =>
  `${safeSegment(repository)}${CACHE_DIRECTORY_SUFFIX}`;

/**
 * Returns whether a `repos/` entry is a bare cache, by name only. Probing `HEAD` fails with
 * ENOTDIR on a stray file, and a `.cloning` leftover or another tool's directory must never be
 * passed to `git worktree prune`.
 */
export const isCacheDirectoryName = (entry: string): boolean =>
  entry.length > CACHE_DIRECTORY_SUFFIX.length && entry.endsWith(CACHE_DIRECTORY_SUFFIX);

const decodeCommit = Schema.decodeUnknownEffect(CommitSha);

interface WorkspaceLayout {
  readonly cache: string;
  readonly staging: string;
  readonly worktree: string;
}

/** Runs one cleanup step, and logs and ignores its failure, so later steps still run. */
type CleanupStep<E> = <A>(resource: string, effect: Effect.Effect<A, E>) => Effect.Effect<void>;

/** The Attempt's checkout: how it is created and removed, and where git runs in it. */
export interface CheckoutOps<E> {
  /** Creates the checkout at the layout's worktree, detached at `commit`. */
  readonly add: (commit: CommitSha) => Effect.Effect<void, E>;
  /** Removes a checkout that `add` created during preparation, so `add` can create it again. */
  readonly discard: Effect.Effect<void, E>;
  /**
   * Runs git in the checkout with the Attempt's repository credentials and `commitIdentity` for
   * the request's `commitAuthor`, which authors the salvage commit and commits the rebased
   * salvage. `args` name the checkout with `-C`.
   */
  readonly git: (
    operation: "prepare" | "cleanup",
    args: ReadonlyArray<string>,
  ) => Effect.Effect<string, E>;
  /** Writes `content` to `path` inside the checkout, creating its directory, and makes it executable. */
  readonly writeExecutable: (path: string, content: string) => Effect.Effect<void, E>;
  /** Removes the checkout when the Attempt releases it, running each step through `cleanup`. */
  readonly remove: (cleanup: CleanupStep<E>) => Effect.Effect<void>;
}

/** Executor-specific operations for the shared provisioning code. */
export interface WorkspaceOps<E> {
  readonly ensureRoots: Effect.Effect<void, E>;
  readonly removePath: (operation: "prepare" | "cleanup", target: string) => Effect.Effect<void, E>;
  readonly cacheExists: Effect.Effect<boolean, E>;
  /** Atomically moves the finished staging clone to the cache path. */
  readonly promoteStaging: Effect.Effect<void, E>;
  /** Runs git on the cached clone with the Attempt's repository credentials. */
  readonly git: (
    operation: "prepare" | "cleanup",
    args: ReadonlyArray<string>,
  ) => Effect.Effect<string, E>;
  readonly checkout: CheckoutOps<E>;
}

/**
 * Returns the checkout as a linked worktree of the cached clone, created and removed with
 * `git worktree`. `ops.git` runs every git command, in the checkout too.
 */
export const linkedWorktree = <E>(
  ops: Pick<WorkspaceOps<E>, "cacheExists" | "git" | "removePath">,
  layout: Pick<WorkspaceLayout, "cache" | "worktree">,
  writeExecutable: (path: string, content: string) => Effect.Effect<void, E>,
): CheckoutOps<E> => ({
  add: (commit) =>
    Effect.asVoid(
      ops.git("prepare", [
        "--git-dir",
        layout.cache,
        "worktree",
        "add",
        "--detach",
        layout.worktree,
        commit,
      ]),
    ),
  discard: Effect.asVoid(
    ops.git("prepare", [
      "--git-dir",
      layout.cache,
      "worktree",
      "remove",
      "--force",
      layout.worktree,
    ]),
  ),
  git: ops.git,
  writeExecutable,
  remove: (cleanup) =>
    Effect.gen(function* () {
      const cacheExists = yield* ops.cacheExists.pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Could not inspect cache during cleanup", {
            worktree: layout.worktree,
            message: String(error),
          }),
        ),
        Effect.orElseSucceed(() => false),
      );
      if (cacheExists) {
        yield* cleanup(
          "git-worktree",
          ops.git("cleanup", [
            "--git-dir",
            layout.cache,
            "worktree",
            "remove",
            "--force",
            layout.worktree,
          ]),
        );
      }
      yield* cleanup("worktree-directory", ops.removePath("cleanup", layout.worktree));
      if (cacheExists) {
        yield* cleanup(
          "cache-registration",
          ops.git("cleanup", ["--git-dir", layout.cache, "worktree", "prune"]),
        );
      }
    }),
});

/**
 * Why a checkout stays on disk:
 *
 * - `reattach`: a restart reattaches its parent task, or repeats a harvest whose result wasn't
 *   stored.
 * - `unconfirmed-stop`: its parent task or its children may still run in it, or its Attempt's
 *   failure isn't stored; the `cancel` that confirms the stop reconciles it.
 * - `unrecorded-salvage`: its salvage is pushed, but no stored record names the salvage.
 * - `unpreserved-work`: its salvage didn't push all of its work.
 * - `recovery`: a later recovery reconciles it.
 */
type KeptReason =
  | "reattach"
  | "unconfirmed-stop"
  | "unrecorded-salvage"
  | "unpreserved-work"
  | "recovery";

/**
 * Whether an Attempt's checkout must stay after its release or recovery, and why. `Removed`
 * means that nothing of the checkout must stay: its removal ran, though a cleanup step that
 * failed can leave files behind.
 */
export type CheckoutDisposition = Data.TaggedEnum<{
  Removed: {};
  Kept: { readonly reason: KeptReason };
}>;
export const CheckoutDisposition = Data.taggedEnum<CheckoutDisposition>();

interface ProvisionOptions<E> {
  readonly request: CheckoutRequest;
  readonly url: string;
  readonly host: string;
  readonly layout: WorkspaceLayout;
  readonly ops: WorkspaceOps<E>;
  /** Completed by the checkout's release. */
  readonly disposition: Deferred.Deferred<CheckoutDisposition>;
}

export interface ProvisionedWorktree {
  readonly workspace: AttemptWorkspace;
  /**
   * Waits for the workspace scope to close and returns the salvage, or `None` after a successful
   * Attempt that no background wait limit ended, or a clean worktree.
   */
  readonly salvaged: Effect.Effect<Option.Option<AttemptSalvage>, AttemptFailure>;
  /**
   * Sets the sink that cleanup records salvage in and reads the transcript from; call before
   * launch. If salvage isn't recorded, cleanup keeps the worktree on disk.
   */
  readonly recordSalvage: (sink: SalvageSink) => Effect.Effect<void>;
  /**
   * Skips checkout removal when the scope closes, so a restart can reattach the parent task or
   * repeat a harvest whose result was not stored.
   */
  readonly keepForReattach: Effect.Effect<void>;
  /** Returns whether the release after `exit` leaves the checkout in place for a reattachment. */
  readonly staysForReattach: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<boolean>;
  /**
   * Skips salvage and checkout removal when the scope closes, because the parent task may still
   * run in the checkout. The executor reconciles it once a stop is confirmed (#523).
   */
  readonly keepUntilStopped: Effect.Effect<void>;
  /**
   * The hooks directory for the children's git (`withGitHooks`), set only for a
   * `permissions: read` Loop. If `None`, the repository's own hooks apply.
   */
  readonly gitHooks: Option.Option<string>;
}

/** The part of an Attempt's sink that its checkout's cleanup uses. */
type SalvageSink = Pick<AttemptChannel.Sink, "salvage" | "transcript">;

/** Whether `envelope` reports a session whose answer returned at its background wait limit. */
const finishedAtWaitLimit = (envelope: AttemptChannel.Envelope) =>
  envelope._tag === "OutboundEnvelope" &&
  envelope.payload._tag === "SessionEvent" &&
  envelope.payload.event._tag === "SessionFinished" &&
  envelope.payload.event.backgroundWaitLimitPassed;

interface ReleaseOptions<E> {
  readonly request: CheckoutRequest;
  readonly host: string;
  readonly layout: Pick<WorkspaceLayout, "worktree">;
  readonly ops: Pick<WorkspaceOps<E>, "checkout">;
  /** Completed by the checkout's release. */
  readonly disposition: Deferred.Deferred<CheckoutDisposition>;
}

/** Why a checkout's release leaves it on disk, as its launch requests it. */
type KeptFor = Extract<KeptReason, "reattach" | "unconfirmed-stop">;

/** Returns the `CleanupStep` that logs a failed step with the Attempt's fields. */
const cleanupFor =
  <E>(options: Pick<ReleaseOptions<E>, "request" | "host" | "layout">): CleanupStep<E> =>
  <A>(resource: string, effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.tapError((error) =>
        Effect.logError("Attempt cleanup operation failed", {
          attemptId: options.request.attemptId,
          worker: options.request.worker,
          host: options.host,
          worktree: options.layout.worktree,
          resource,
          message: String(error),
        }),
      ),
      Effect.ignore,
    );

/**
 * Registers the checkout's finalizer. On a non-success exit, or a success where a session's answer
 * returned at its background wait limit, salvages a checked-out worktree before removing it; a
 * worktree with unpreserved work stays on disk. Completes `options.disposition` with whether the
 * worktree stays. `waitLimit` is the background wait limit, in minutes, that the Attempt's children
 * ran with. `checkedOut` contains the base commit once a worktree exists.
 *
 * A reattached worktree has a `reattachment`, whose `confirmStop` precedes its salvage. If the scope
 * fails or is interrupted before the launch installs a salvage recorder, the worktree stays on disk,
 * so that the next try or process can reattach it.
 */
const registerRelease = Effect.fn("Executor.registerRelease")(function* <E extends Error>(
  options: ReleaseOptions<E>,
  waitLimit: Option.Option<number>,
  reattachment: Option.Option<{ readonly confirmStop: Effect.Effect<void, E> }>,
) {
  const { layout, ops, request } = options;
  const checkedOut = yield* Ref.make(Option.none<CommitSha>());
  const salvaged = yield* Deferred.make<Option.Option<AttemptSalvage>, AttemptFailure>();
  const recorder = yield* Ref.make(Option.none<SalvageSink>());
  const cleanup = cleanupFor(options);
  const kept = yield* Ref.make(Option.none<KeptFor>());
  const keeps = (reason: KeptReason) =>
    Deferred.succeed(options.disposition, CheckoutDisposition.Kept({ reason }));
  /**
   * Returns whether the transcript reports a session whose answer returned at its background wait
   * limit. The child's background work then ended before the Attempt's work was pushed. Returns
   * `true` if the transcript can't be read, so that cleanup keeps the work.
   */
  const waitLimitPassed = Effect.fn("Executor.waitLimitPassed")(function* () {
    const fields = {
      attemptId: request.attemptId,
      worker: request.worker,
      host: options.host,
      worktree: layout.worktree,
    };
    yield* Effect.annotateCurrentSpan(fields);
    if (Option.isNone(waitLimit)) {
      yield* Effect.logInfo(
        "The successful Attempt ran without a background wait limit; its checkout is removed without salvage",
        fields,
      );
      return false;
    }
    const limited = { ...fields, maxBackgroundWaitMinutes: waitLimit.value };
    const sink = yield* Ref.get(recorder);
    if (Option.isNone(sink)) {
      yield* Effect.logInfo(
        "The Attempt ended before its launch, so it has no transcript that shows an answer at its background wait limit; its checkout is removed without salvage",
        limited,
      );
      return false;
    }
    const transcript = yield* Effect.result(sink.value.transcript);
    if (Result.isFailure(transcript)) {
      yield* Effect.logWarning(
        "Could not read the transcript of a successful Attempt with a background wait limit; salvaging its checkout",
        { ...limited, errorTag: transcript.failure._tag },
      );
      return true;
    }
    if (!transcript.success.some(finishedAtWaitLimit)) {
      yield* Effect.logInfo(
        "No session's answer returned at the Attempt's background wait limit; its checkout is removed without salvage",
        limited,
      );
      return false;
    }
    yield* Effect.logInfo(
      "A session's answer returned at its background wait limit; salvaging the checkout of the successful Attempt",
      limited,
    );
    return true;
  });
  /** Returns why the release after `exit` leaves the checkout in place, or `None`. */
  const keptForAfter = Effect.fnUntraced(function* (exit: Exit.Exit<unknown, unknown>) {
    const launchedWith = yield* Ref.get(recorder);
    const requested = yield* Ref.get(kept);
    return Option.orElse(requested, () =>
      Option.isSome(reattachment) && Exit.isFailure(exit) && Option.isNone(launchedWith)
        ? Option.some<KeptFor>("reattach")
        : Option.none(),
    );
  });
  // `kept` is checked even after a successful launch: a failed result write keeps the checkout.
  yield* Effect.addFinalizer(
    Effect.fn("Executor.releaseWorktree")(function* (exit) {
      yield* Effect.annotateCurrentSpan({
        attemptId: request.attemptId,
        worker: request.worker,
        repository: request.repository,
        host: options.host,
      });
      const keptFor = yield* keptForAfter(exit);
      if (Option.isSome(keptFor)) {
        yield* Deferred.succeed(salvaged, Option.none());
        yield* keeps(keptFor.value);
        yield* Effect.logInfo(
          keptFor.value === "reattach"
            ? "Leaving the checkout in place for the Attempt's reattachment"
            : "Leaving the checkout in place, without salvage, until the Attempt's parent task is confirmed stopped",
          {
            attemptId: request.attemptId,
            worker: request.worker,
            host: options.host,
            worktree: layout.worktree,
          },
        );
        return;
      }
      const stopped = yield* Option.match(reattachment, {
        onNone: () => Effect.void,
        onSome: ({ confirmStop }) => confirmStop,
      }).pipe(Effect.result);
      if (Result.isFailure(stopped)) {
        yield* Deferred.succeed(salvaged, Option.none());
        yield* keeps("unconfirmed-stop");
        yield* Effect.logWarning(
          "Checkout retained because its parent task is not confirmed stopped",
          {
            attemptId: request.attemptId,
            worker: request.worker,
            message: String(stopped.failure),
          },
        );
        return;
      }
      const baseCommit = yield* Ref.get(checkedOut);
      const salvages =
        Option.isSome(baseCommit) && (!Exit.isSuccess(exit) || (yield* waitLimitPassed()));
      const salvage = salvages
        ? request.permissions === "read"
          ? yield* Effect.logInfo(
              "The Attempt's Loop has read permissions, so its checkout is removed without salvage",
              {
                attemptId: request.attemptId,
                worker: request.worker,
                loop: request.loop,
                host: options.host,
                worktree: layout.worktree,
              },
            ).pipe(Effect.as(Option.none<AttemptSalvage>()))
          : yield* salvageWorktree({
              attemptId: request.attemptId,
              repository: request.repository,
              worker: request.worker,
              host: options.host,
              worktree: layout.worktree,
              baseCommit,
              ref: request.salvageRef,
              rejected: Option.none(),
              git: (args) => ops.checkout.git("cleanup", args),
            })
        : Option.none<AttemptSalvage>();
      if (Option.isSome(salvage)) {
        const record = yield* Ref.get(recorder);
        if (Option.isNone(record)) {
          yield* Deferred.succeed(salvaged, salvage);
          yield* keeps("unrecorded-salvage");
          yield* Effect.logWarning("Attempt worktree retained; no salvage recorder installed", {
            attemptId: request.attemptId,
            worktree: layout.worktree,
          });
          return;
        }
        const recorded = yield* Effect.result(record.value.salvage(salvage.value));
        if (Result.isFailure(recorded)) {
          yield* Deferred.fail(salvaged, recorded.failure);
          yield* keeps("unrecorded-salvage");
          yield* Effect.logError("Attempt salvage could not be recorded; checkout retained", {
            attemptId: request.attemptId,
            worktree: layout.worktree,
            errorTag: recorded.failure._tag,
          });
          return;
        }
      }
      yield* Deferred.succeed(salvaged, salvage);
      if (Option.exists(salvage, ({ _tag }) => _tag !== "Pushed")) {
        yield* keeps("unpreserved-work");
        yield* Effect.logWarning("Attempt worktree retained; salvage did not preserve all work", {
          attemptId: request.attemptId,
          worker: request.worker,
          host: options.host,
          worktree: layout.worktree,
        });
        return;
      }
      yield* Effect.logInfo("Cleaning Attempt workspace", {
        attemptId: request.attemptId,
        worker: request.worker,
        host: options.host,
        worktree: layout.worktree,
      });
      yield* ops.checkout.remove(cleanup);
      yield* Deferred.succeed(options.disposition, CheckoutDisposition.Removed());
    }),
  );
  return {
    checkedOut,
    salvaged: Deferred.await(salvaged),
    recordSalvage: (sink: SalvageSink) => Ref.set(recorder, Option.some(sink)),
    keepForReattach: Ref.set(kept, Option.some<KeptFor>("reattach")),
    staysForReattach: (exit: Exit.Exit<unknown, unknown>) =>
      Effect.map(keptForAfter(exit), Option.contains<KeptFor>("reattach")),
    keepUntilStopped: Ref.set(kept, Option.some<KeptFor>("unconfirmed-stop")),
  };
});

/**
 * For a `permissions: read` Loop, writes `prePushHook` to a hooks directory inside the
 * checkout's git directory and returns the directory. Returns `None` for `write`.
 */
const installPrePushHook = Effect.fn("Executor.installPrePushHook")(function* <E>(options: {
  readonly request: CheckoutRequest;
  readonly host: string;
  readonly layout: Pick<WorkspaceLayout, "worktree">;
  readonly ops: Pick<WorkspaceOps<E>, "checkout">;
}) {
  const { layout, ops, request } = options;
  const fields = {
    attemptId: request.attemptId,
    worker: request.worker,
    loop: request.loop,
    permissions: request.permissions,
    host: options.host,
  };
  yield* Effect.annotateCurrentSpan(fields);
  if (request.permissions === "write") {
    yield* Effect.logDebug(
      "The Attempt's Loop may push; its checkout keeps git's own hooks",
      fields,
    );
    return Option.none<string>();
  }
  const gitDirectory = (yield* ops.checkout.git("prepare", [
    "-C",
    layout.worktree,
    "rev-parse",
    "--absolute-git-dir",
  ])).trim();
  const hooks = `${gitDirectory}/${PRE_PUSH_HOOKS_DIRECTORY}`;
  yield* ops.checkout.writeExecutable(`${hooks}/pre-push`, prePushHook(request.loop));
  yield* Effect.logInfo(
    "The Attempt's Loop has read permissions; its checkout's pre-push hook explains a refused push",
    { ...fields, hooks },
  );
  return Option.some(hooks);
});

interface SalvageCheckout {
  /** The salvage applied on top of the base commit. */
  readonly resume: Option.Option<SalvagePushed>;
  /** The salvage that conflicts with the base commit and wasn't applied. */
  readonly conflicting: Option.Option<SalvagePushed>;
}

const withoutSalvage: SalvageCheckout = { resume: Option.none(), conflicting: Option.none() };

/**
 * Creates the Attempt's detached worktree at `base`, with the previous Attempt's salvage rebased
 * on top if the request resumes one (#282). A salvage with no changes beyond `base` is dropped;
 * one that doesn't rebase cleanly isn't applied.
 */
const checkOutWorktree = Effect.fn("Executor.checkOutWorktree")(function* <E extends Error>(
  options: ProvisionOptions<E>,
  base: CommitSha,
  salvage: Option.Option<SalvagePushed>,
) {
  const { layout, ops, request } = options;
  const inCache = (args: ReadonlyArray<string>) =>
    ops.git("prepare", ["--git-dir", layout.cache, ...args]);
  const add = ops.checkout.add;
  if (Option.isNone(salvage)) {
    yield* add(base);
    return withoutSalvage;
  }
  const { ref, commit } = salvage.value;
  const fields = {
    attemptId: request.attemptId,
    worker: request.worker,
    host: options.host,
    ref,
    commit,
    base,
  };
  const setAside = (reason: string, message: string) =>
    Effect.gen(function* () {
      yield* Effect.logWarning(reason, { ...fields, message });
      yield* add(base);
      return { resume: Option.none(), conflicting: salvage } satisfies SalvageCheckout;
    });
  const forkPoint = yield* inCache(["merge-base", base, commit]).pipe(
    Effect.map((output) => output.trim()),
    Effect.result,
  );
  if (Result.isFailure(forkPoint)) {
    return yield* setAside(
      "The previous salvage shares no history with the revision; the Attempt starts from the revision and the salvage stays on its branch",
      failureMessage(forkPoint.failure),
    );
  }
  const changed = (yield* inCache(["diff", "--name-only", forkPoint.success, commit])).trim();
  if (changed === "") {
    yield* Effect.logInfo(
      "The previous salvage holds no changes beyond the revision; the Attempt starts from the revision",
      fields,
    );
    yield* add(base);
    return withoutSalvage;
  }
  yield* add(commit);
  if (forkPoint.success === base) {
    yield* Effect.logInfo("Resuming the Attempt from the previous salvage", fields);
    return { resume: salvage, conflicting: Option.none() } satisfies SalvageCheckout;
  }
  const rebased = yield* ops.checkout
    .git("prepare", [
      "-C",
      layout.worktree,
      "-c",
      "commit.gpgsign=false",
      "rebase",
      "--no-verify",
      "--onto",
      base,
      forkPoint.success,
    ])
    .pipe(Effect.result);
  if (Result.isFailure(rebased)) {
    yield* ops.checkout.discard;
    return yield* setAside(
      "The previous salvage does not rebase onto the revision; the Attempt starts from the revision and the salvage stays on its branch",
      failureMessage(rebased.failure),
    );
  }
  const rebasedHead = (yield* ops.checkout.git("prepare", [
    "-C",
    layout.worktree,
    "rev-parse",
    "HEAD",
  ])).trim();
  if (rebasedHead === base) {
    yield* Effect.logInfo(
      "The revision already holds the previous salvage's changes; the Attempt starts from the revision",
      fields,
    );
    return withoutSalvage;
  }
  yield* Effect.logInfo(
    "Resuming the Attempt from the previous salvage, rebased onto the revision",
    { ...fields, forkPoint: forkPoint.success, rebasedHead },
  );
  return { resume: salvage, conflicting: Option.none() } satisfies SalvageCheckout;
});

/**
 * Clones into a staging directory and promotes it on success, gives the cache the standard fetch
 * refspec, fetches the requested revision, and checks out a detached worktree at the resolved
 * commit, applying the previous Attempt's salvage if the request resumes one. Registers the
 * release finalizer before the first filesystem change.
 */
export const provisionWorktree = Effect.fn("Executor.provisionWorktree")(function* <
  E extends Error,
>(options: ProvisionOptions<E>) {
  const { layout, ops, request } = options;
  yield* Effect.annotateCurrentSpan({
    attemptId: request.attemptId,
    worker: request.worker,
    host: options.host,
    repository: request.repository,
  });
  // Registered first so a failed worktree creation, which can leave a directory and a
  // bare-cache registration, is also cleaned up.
  const release = yield* registerRelease(options, request.maxBackgroundWaitMinutes, Option.none());
  const cleanup = cleanupFor(options);
  yield* ops.ensureRoots;
  yield* ops.removePath("prepare", layout.worktree);
  if (yield* ops.cacheExists) {
    yield* ops.git("prepare", [
      "--git-dir",
      layout.cache,
      "remote",
      "set-url",
      "origin",
      options.url,
    ]);
  } else {
    // Removes the staging clone before releasing the lock, including on interruption between
    // clone and promotion.
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          cleanup("partial-clone", ops.removePath("cleanup", layout.staging)),
        );
        yield* ops.removePath("prepare", layout.staging);
        yield* ops.git("prepare", [
          "clone",
          "--bare",
          "--filter=blob:none",
          options.url,
          layout.staging,
        ]);
        yield* ops.promoteStaging;
      }),
    );
  }
  yield* ops.git("prepare", [
    "--git-dir",
    layout.cache,
    "config",
    "--replace-all",
    "remote.origin.fetch",
    REMOTE_TRACKING_REFSPEC,
  ]);
  yield* ops.git("prepare", [
    "--git-dir",
    layout.cache,
    "fetch",
    "--force",
    "--prune",
    "--refmap=",
    "origin",
    request.revision,
  ]);
  const resolved = (yield* ops.git("prepare", [
    "--git-dir",
    layout.cache,
    "rev-parse",
    "FETCH_HEAD",
  ])).trim();
  const baseCommit = yield* decodeCommit(resolved).pipe(
    Effect.mapError((cause) =>
      ExecutorOperationError.make({
        operation: "prepare",
        message: "Git returned an invalid object ID",
        cause,
      }),
    ),
  );
  const salvage = yield* fetchSalvage(options, request.resume);
  const checkout = yield* checkOutWorktree(options, baseCommit, salvage);
  yield* Ref.set(release.checkedOut, Option.some(baseCommit));
  yield* ops.checkout.git("prepare", [
    "-C",
    layout.worktree,
    "update-ref",
    BASE_COMMIT_REF,
    baseCommit,
  ]);
  const gitHooks = yield* installPrePushHook(options);
  const preparedAt = yield* DateTime.now;
  return {
    workspace: AttemptWorkspace.make({
      worker: request.worker,
      spec: AttemptChannel.RunSpec.make({
        attemptId: request.attemptId,
        repository: request.repository,
        revision: request.revision,
        baseCommit,
        payload: request.payload,
        task: request.task,
        agent: request.agent,
        maxChildren: request.maxChildren,
        maxBackgroundWaitMinutes: request.maxBackgroundWaitMinutes,
        maxReattachMinutes: request.maxReattachMinutes,
        allowUsageCredits: request.allowUsageCredits,
        repositoryTrust: request.repositoryTrust,
        resume: checkout.resume,
        conflictingSalvage: checkout.conflicting,
        preparedAt: Option.some(preparedAt),
        botLogin: request.writerLogin,
        tools: request.tools,
        toolBudget: request.toolBudget,
        toolStream: request.toolStream,
        requiresCi: request.requiresCi,
      }),
      worktree: WorktreePath.make(layout.worktree),
    }),
    salvaged: release.salvaged,
    recordSalvage: release.recordSalvage,
    keepForReattach: release.keepForReattach,
    staysForReattach: release.staysForReattach,
    keepUntilStopped: release.keepUntilStopped,
    gitHooks,
  } satisfies ProvisionedWorktree;
});

interface ReattachOptions<E> extends ReleaseOptions<E> {
  /** The RunSpec from the parent's durable request. */
  readonly spec: AttemptChannel.RunSpec;
  readonly confirmStop: Effect.Effect<void, E>;
}

/**
 * Reuses an Attempt's checkout after an orchestrator restart without cloning, fetching, or
 * checking out. The same release as a new checkout salvages and removes it when the Attempt
 * ends.
 */
export const reattachWorktree = Effect.fn("Executor.reattachWorktree")(function* <E extends Error>(
  options: ReattachOptions<E>,
) {
  const { layout, request, spec } = options;
  yield* Effect.annotateCurrentSpan({
    attemptId: request.attemptId,
    worker: request.worker,
    host: options.host,
    repository: request.repository,
  });
  // The spec carries the limit that the Attempt ran with; the request has the current setting.
  const release = yield* registerRelease(
    options,
    spec.maxBackgroundWaitMinutes,
    Option.some({ confirmStop: options.confirmStop }),
  );
  yield* Ref.set(release.checkedOut, Option.some(spec.baseCommit));
  yield* options.ops.checkout.git("prepare", [
    "-C",
    layout.worktree,
    "update-ref",
    BASE_COMMIT_REF,
    spec.baseCommit,
  ]);
  const gitHooks = yield* installPrePushHook(options);
  return {
    workspace: AttemptWorkspace.make({
      worker: request.worker,
      spec,
      worktree: WorktreePath.make(layout.worktree),
    }),
    salvaged: release.salvaged,
    recordSalvage: release.recordSalvage,
    keepForReattach: release.keepForReattach,
    staysForReattach: release.staysForReattach,
    keepUntilStopped: release.keepUntilStopped,
    gitHooks,
  } satisfies ProvisionedWorktree;
});

interface RecoveryOptions<E> {
  readonly attempt: AttemptRecovery;
  readonly host: string;
  readonly worktree: string;
  /**
   * Runs git in the checkout with the Worker's repository credentials. For an Attempt that is
   * salvaged, it also sets the `commitIdentity` that authors the salvage commit.
   */
  readonly git: (args: ReadonlyArray<string>) => Effect.Effect<string, E>;
  /** Removes the checkout and its registration in the cached clone. */
  readonly removeCheckout: Effect.Effect<void, E>;
}

/**
 * Returns the recovery of an unsuccessful Attempt's checkout that its launch kept while the parent
 * task's stop was unconfirmed.
 */
export const keptCheckoutRecovery = (request: CheckoutRequest): AttemptRecovery => ({
  attemptId: request.attemptId,
  worker: request.worker,
  repository: request.repository,
  ref: request.salvageRef,
  permissions: request.permissions,
  succeeded: false,
  open: false,
  rejected: Option.none(),
});

/** Returns the span and log fields of `attempt`, with whether its recorded salvage was rejected. */
export const recoveryFields = (attempt: AttemptRecovery) => ({
  ...attempt,
  rejected: Option.isSome(attempt.rejected),
});

/**
 * Reconciles a checkout left by an earlier process, or kept while its parent task's stop was
 * unconfirmed: reads its saved base commit, salvages it, and removes the worktree
 * only after its work is pushed. Checkouts of succeeded Attempts and of `permissions: read` Loops
 * are removed without salvage.
 */
export const recoverWorktree = Effect.fn("Executor.recoverWorktree")(function* <
  E extends Error,
  RecordError,
>(
  options: RecoveryOptions<E>,
  record: (salvage: AttemptSalvage) => Effect.Effect<void, RecordError>,
) {
  const { attempt, host, worktree } = options;
  const fields = { ...recoveryFields(attempt), host, worktree };
  yield* Effect.annotateCurrentSpan(fields);
  if (attempt.succeeded || attempt.permissions === "read") {
    yield* options.removeCheckout;
    yield* Effect.logInfo(
      attempt.succeeded
        ? "Released the checkout of a succeeded Attempt"
        : "Released the checkout of an Attempt whose Loop has read permissions, without salvage",
      fields,
    );
    return;
  }
  const baseCommit = yield* options
    .git(["-C", worktree, "rev-parse", "--verify", BASE_COMMIT_REF])
    .pipe(
      Effect.flatMap((value) => decodeCommit(value.trim())),
      Effect.tapError((error) =>
        Effect.logWarning(
          "Could not read the checkout's saved base commit; recovering without it",
          {
            ...fields,
            message: String(error),
          },
        ),
      ),
      Effect.option,
    );
  const salvage = yield* salvageWorktree({
    ...attempt,
    host,
    worktree,
    baseCommit,
    git: options.git,
  });
  if (Option.isSome(salvage)) {
    yield* record(salvage.value);
    if (salvage.value._tag !== "Pushed") return;
  }
  yield* options.removeCheckout;
  yield* Effect.logInfo("Reconciled and released Attempt salvage", fields);
});

/**
 * Fetches the previous Attempt's salvage ref into the cache. If the ref no longer exists, logs
 * a warning and the Attempt starts from its base revision.
 */
const fetchSalvage = Effect.fn("Executor.fetchSalvage")(function* <E>(
  options: ProvisionOptions<E>,
  resume: Option.Option<SalvagePushed>,
) {
  if (Option.isNone(resume)) return Option.none<SalvagePushed>();
  const { layout, ops, request } = options;
  const fields = {
    attemptId: request.attemptId,
    worker: request.worker,
    host: options.host,
    ref: resume.value.ref,
  };
  yield* Effect.annotateCurrentSpan(fields);
  const ref = `refs/heads/${resume.value.ref}`;
  const advertised = yield* ops.git("prepare", [
    "--git-dir",
    layout.cache,
    "ls-remote",
    "--heads",
    "origin",
    ref,
  ]);
  if (advertised.trim() === "") {
    yield* Effect.logWarning(
      "Salvage ref deleted; the Attempt starts from its base revision",
      fields,
    );
    return Option.none<SalvagePushed>();
  }
  const fetched = yield* ops
    .git("prepare", [
      "--git-dir",
      layout.cache,
      "fetch",
      "--force",
      "--refmap=",
      "origin",
      `refs/heads/${resume.value.ref}`,
    ])
    .pipe(
      Effect.andThen(ops.git("prepare", ["--git-dir", layout.cache, "rev-parse", "FETCH_HEAD"])),
      Effect.flatMap((output) =>
        decodeCommit(output.trim()).pipe(
          Effect.mapError((cause) =>
            ExecutorOperationError.make({
              operation: "prepare",
              message: "Git returned an invalid salvage object ID",
              cause,
            }),
          ),
        ),
      ),
    );
  if (fetched !== resume.value.commit) {
    yield* Effect.logWarning("Salvage ref moved since it was recorded; resuming from its head", {
      ...fields,
      recorded: resume.value.commit,
      current: fetched,
    });
  }
  yield* Effect.logInfo("Fetched the previous Attempt's salvage", { ...fields, commit: fetched });
  return Option.some(SalvagePushed.make({ ref: resume.value.ref, commit: fetched }));
});
