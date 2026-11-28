import type { ChildHost } from "@usine/agents/child-host";
import type { BrainSpec } from "@usine/core/agent/brain";
import type * as AttemptChannel from "@usine/core/attempt/channel";
import { type AttemptFailure, InfraFailure } from "@usine/core/attempt/failure";
import type {
  AttemptRecovery,
  AttemptSalvage,
  RecoveredLeftovers,
  RecoverySink,
} from "@usine/core/attempt/salvage";
import type { RepositoryName } from "@usine/core/repository";
import { harvestFacts, harvestPostedComments } from "@usine/core/step/harvest";
import type { BotAccount, GatewayCredentialKind, MachineId } from "@usine/core/worker";
import { Crypto, Deferred, Effect, Exit, Option, Ref, Scope } from "effect";
import { childEnvironment, commitIdentity } from "../child-environment.ts";
import {
  durableSessionFor,
  type DurableSessionOptions,
  type PostedCommentsHarvest,
} from "../durable-session.ts";
import {
  type CheckoutRequest,
  type ExecutorError,
  type ExecutorOperation,
  ExecutorOperationError,
} from "../executor.ts";
import { keyedLockFor } from "../keyed-lock.ts";
import { prepareOutputs, readOutputs } from "../outputs.ts";
import type { AcquiredAttempt } from "../prepared-attempt.ts";
import {
  type CheckoutOps,
  keptCheckoutRecovery,
  linkedWorktree,
  type ProvisionedWorktree,
  provisionWorktree,
  reattachWorktree,
  recoverWorktree,
  recoveryFields,
  type WorkspaceOps,
} from "../provision.ts";

/** Where an Attempt's cached clone and checkout are on its place. */
export interface CheckoutLayout {
  readonly cache: string;
  /** Where a new cached clone is cloned before it is moved to `cache`. */
  readonly staging: string;
  readonly worktree: string;
  /** The directories that hold the cached clones and the checkouts. */
  readonly roots: ReadonlyArray<string>;
}

export interface CommandOptions {
  /** The directory the command runs in. Defaults to the place's own. */
  readonly cwd?: string;
  /** Variables set on top of the command's environment. */
  readonly environment?: Record<string, string>;
  /** The limit on each output stream, in bytes. Unlimited if `undefined`. */
  readonly maxOutputBytes?: number | undefined;
}

/**
 * Runs `command` with `args` at the Attempt's place and returns its standard output. Fails with
 * an `ExecutorError` that names the command if it can't run or exits with a nonzero code.
 */
export type RunCommand = (
  operation: ExecutorOperation,
  command: string,
  args: ReadonlyArray<string>,
  options?: CommandOptions,
) => Effect.Effect<string, ExecutorError>;

/** The commands at an Attempt's place that need no repository access. */
export interface PlaceCommands {
  readonly run: RunCommand;
  readonly exists: (
    operation: ExecutorOperation,
    path: string,
  ) => Effect.Effect<boolean, ExecutorError>;
  /** Creates each directory in `paths` with its parents. */
  readonly makeDirectories: (paths: ReadonlyArray<string>) => Effect.Effect<void, ExecutorError>;
  /** Removes `path` recursively; succeeds if it doesn't exist. */
  readonly remove: (
    operation: "prepare" | "cleanup",
    path: string,
  ) => Effect.Effect<void, ExecutorError>;
  /** Moves `from` to `to` in one step. */
  readonly rename: (from: string, to: string) => Effect.Effect<void, ExecutorError>;
  /** Writes `content` to `path`, creating its directory, and makes it executable. */
  readonly writeExecutable: (path: string, content: string) => Effect.Effect<void, ExecutorError>;
}

/** Where a launched Attempt's children run. */
export interface ChildLaunch {
  readonly host: ChildHost;
  /** The provider's ID of a machine created for the Attempt, or `None`. */
  readonly machine: Option.Option<MachineId>;
  /** The children's environment, before the commit identity and the hooks path are added. */
  readonly environment: Record<string, string>;
  readonly gatewayCredential: Effect.Effect<Option.Option<GatewayCredentialKind>>;
}

/** The Attempt's repository access, held until its scope closes. */
export interface CheckoutAccess {
  /**
   * Runs a command with the access: refreshes it first, sets its environment under
   * `options.environment`, and scrubs it from the output.
   */
  readonly run: RunCommand;
}

/** The access that a preparation holds until the Attempt is released. */
export interface PreparationAccess extends CheckoutAccess {
  /**
   * Returns where the launch of `spec` runs its children. Anything it starts or watches for the
   * launch is released with the scope.
   */
  readonly children: (
    spec: AttemptChannel.RunSpec,
    io: AttemptChannel.Sink,
  ) => Effect.Effect<ChildLaunch, AttemptFailure, Scope.Scope>;
}

/** Runs git with the arguments' own `--git-dir` or `-C`. */
export type CheckoutGit = (
  operation: "prepare" | "cleanup",
  args: ReadonlyArray<string>,
) => Effect.Effect<string, ExecutorError>;

/** How an Attempt's checkout is laid out, created, and removed. */
export interface CheckoutForm {
  readonly layout: CheckoutLayout;
  /** The URL the cached clone fetches from. */
  readonly url: string;
  /**
   * Whether the Attempts of the place's Worker share the cached clone. If they do, preparing a new
   * checkout holds a lock per repository, and access is acquired once the lock is held.
   */
  readonly sharesCache: boolean;
  /** Returns how a preparation creates, discards, and removes the checkout, with `git`. */
  readonly operations: (git: CheckoutGit) => CheckoutOps<ExecutorError>;
  /** Removes the checkout that a recovery reconciles, with `git`. */
  readonly remove: (git: CheckoutGit) => Effect.Effect<void, ExecutorError>;
}

/** Where one Attempt runs, as its worker kind provides it. */
export interface AttemptPlace {
  /** The host in log lines and spans. */
  readonly host: string;
  readonly commands: PlaceCommands;
  readonly access: {
    /** Acquires access for a preparation of an Attempt whose parent runs `brain`. */
    readonly prepare: (
      brain: BrainSpec,
    ) => Effect.Effect<PreparationAccess, ExecutorError, Scope.Scope>;
    /** Acquires access for a salvage or a harvest after the Attempt's launch. */
    readonly cleanup: Effect.Effect<CheckoutAccess, ExecutorError, Scope.Scope>;
  };
  /** Confirms that no child of the Attempt still runs in the checkout, or fails. */
  readonly stop: (operation: "prepare" | "cleanup") => Effect.Effect<void, ExecutorError>;
  readonly form: CheckoutForm;
  /**
   * Disposes of the place after a release or a recovery, once its access is released.
   * `checkoutStays` is whether the checkout must stay for a reattachment or a later recovery.
   * Called again when a kept checkout is reconciled.
   */
  readonly dispose: (checkoutStays: boolean) => Effect.Effect<void>;
}

/** The place that a recovery found for an Attempt. */
export interface RecoveredPlace {
  readonly place: AttemptPlace;
  /** Whether the kind's listing has the checkout. The lifecycle then checks that it exists. */
  readonly listed: boolean;
}

export interface CheckoutLifecycleOptions extends DurableSessionOptions {
  /** The prefix of span names, such as `LocalExecutor`. */
  readonly spanPrefix: string;
  /** The worker kind in messages, such as `local`. */
  readonly label: string;
}

/**
 * Returns the checkout as a linked worktree of the cached clone, created and removed with
 * `git worktree`, with `commands` for the files around it.
 */
export const linkedWorktreeForm = (
  commands: PlaceCommands,
  options: Pick<CheckoutForm, "layout" | "url" | "sharesCache">,
): CheckoutForm => {
  const { layout } = options;
  return {
    ...options,
    operations: (git) =>
      linkedWorktree(
        {
          cacheExists: commands.exists("cleanup", layout.cache),
          git,
          removePath: commands.remove,
        },
        layout,
        commands.writeExecutable,
      ),
    remove: (git) =>
      Effect.asVoid(
        git("cleanup", [
          "--git-dir",
          layout.cache,
          "worktree",
          "remove",
          "--force",
          layout.worktree,
        ]),
      ),
  };
};

/** Splits a command's output into lines, without the final newline. */
const lines = (stdout: string): ReadonlyArray<string> =>
  stdout === "" ? [] : stdout.replace(/\n$/u, "").split("\n");

/**
 * Returns the lifecycle of the Attempts of one worker kind: preparation or reattachment of
 * their checkouts, the guarded release, reconciliation of a kept checkout, recovery after a
 * restart, and the durable session operations. Each Attempt's parent is a durable task in this
 * process (`AttemptRuntime`). The kind supplies the place where each Attempt runs.
 */
export const checkoutLifecycleFor = Effect.fn("CheckoutLifecycle.for")(function* (
  options: CheckoutLifecycleOptions,
) {
  const crypto = yield* Crypto.Crypto;
  const session = yield* durableSessionFor({ interruptGrace: options.interruptGrace });
  const clones = yield* keyedLockFor<RepositoryName>();
  const { label } = options;
  const span = (name: string) => `${options.spanPrefix}.${name}`;

  const inCheckout =
    (operation: ExecutorOperation, place: AttemptPlace, access: CheckoutAccess) =>
    (command: string, args: ReadonlyArray<string>, maxOutputBytes?: number) =>
      access.run(operation, command, args, { cwd: place.form.layout.worktree, maxOutputBytes });

  const harvestCommand =
    (operation: ExecutorOperation, place: AttemptPlace, access: CheckoutAccess) =>
    (command: "git" | "gh", args: ReadonlyArray<string>) =>
      inCheckout(operation, place, access)(command, args).pipe(Effect.map(lines));

  /** Runs git with `access` and `author` as the author and committer. */
  const accessGit =
    (access: CheckoutAccess, author: BotAccount): CheckoutGit =>
    (operation, args) =>
      access.run(operation, "git", args, { environment: commitIdentity(author) });

  const recoveryComments =
    (place: AttemptPlace): PostedCommentsHarvest =>
    (spec, windows) =>
      Effect.scoped(
        Effect.gen(function* () {
          const access = yield* place.access.cleanup;
          return yield* harvestPostedComments(
            spec,
            harvestCommand("cleanup", place, access),
            windows,
          );
        }),
      );

  /**
   * Stops the children in `attempt`'s checkout, salvages it with new access, records the salvage
   * through `record`, and removes the checkout once its work is pushed. An Attempt that succeeded
   * or whose Loop has read permissions has nothing to salvage, so its checkout is removed without
   * access. Returns whether the checkout stays because its salvage isn't pushed. See
   * `recoverWorktree`.
   */
  const reconcileCheckout = Effect.fn(span("reconcileCheckout"))(function* <E, A>(
    attempt: AttemptRecovery,
    place: AttemptPlace,
    record: RecoverySink<E>["salvage"],
    commitAuthor: Effect.Effect<BotAccount, A>,
  ) {
    const worktree = place.form.layout.worktree;
    yield* Effect.annotateCurrentSpan({
      attemptId: attempt.attemptId,
      worker: attempt.worker,
      host: place.host,
      worktree,
    });
    const retained = yield* Ref.make(false);
    const recording = (salvage: AttemptSalvage) =>
      record(salvage).pipe(
        Effect.andThen(salvage._tag === "Pushed" ? Effect.void : Ref.set(retained, true)),
      );
    const reconcile = (git: CheckoutGit) =>
      recoverWorktree(
        {
          attempt,
          host: place.host,
          worktree,
          git: (args) => git("cleanup", args),
          removeCheckout: place.form.remove(git),
        },
        recording,
      );
    if (attempt.succeeded || attempt.permissions === "read") {
      yield* place.stop("cleanup");
      yield* reconcile((operation, args) => place.commands.run(operation, "git", args));
      return false;
    }
    const author = yield* commitAuthor;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const access = yield* place.access.cleanup;
        yield* place.stop("cleanup");
        yield* reconcile(accessGit(access, author));
      }),
    );
    return yield* Ref.get(retained);
  });

  /**
   * Reconciles the checkout that the launch of `request` kept while its parent task's stop was
   * unconfirmed, then tells the place whether it stays. Does nothing else if the checkout is gone.
   */
  const reconcileKept = Effect.fn(span("reconcileKept"))(function* (
    request: CheckoutRequest,
    place: AttemptPlace,
    record: AttemptChannel.Sink["salvage"],
  ) {
    const fields = {
      attemptId: request.attemptId,
      worker: request.worker,
      host: place.host,
      worktree: place.form.layout.worktree,
    };
    yield* Effect.annotateCurrentSpan(fields);
    if (!(yield* place.commands.exists("cleanup", fields.worktree))) {
      yield* Effect.logInfo("The kept checkout is gone; nothing to reconcile", fields);
      return yield* place.dispose(false);
    }
    const retained = yield* reconcileCheckout(
      keptCheckoutRecovery(request),
      place,
      record,
      Effect.succeed(request.commitAuthor),
    );
    yield* place.dispose(retained);
  });

  /**
   * Stops the parent task of `attempt`, locates its place with `locate`, records the comments of
   * an open Attempt whose parent failed before the restart, and reconciles its checkout.
   */
  const recover = Effect.fn(span("recover"))(function* <E, A>(
    attempt: AttemptRecovery,
    record: RecoverySink<E>,
    commitAuthor: Effect.Effect<BotAccount, A>,
    locate: Effect.Effect<RecoveredPlace, ExecutorError>,
  ) {
    yield* Effect.annotateCurrentSpan(recoveryFields(attempt));
    yield* session.stopForRecovery(attempt);
    const { place, listed } = yield* locate;
    const worktree = place.form.layout.worktree;
    yield* Effect.annotateCurrentSpan({ host: place.host, worktree });
    const stays = yield* Ref.make(false);
    yield* Effect.addFinalizer((exit) =>
      Ref.get(stays).pipe(Effect.flatMap((kept) => place.dispose(kept || Exit.isFailure(exit)))),
    );
    const present = listed && (yield* place.commands.exists("cleanup", worktree));
    yield* session.recoverPostedComments(
      attempt,
      present ? Option.some(recoveryComments(place)) : Option.none(),
      record,
    );
    if (!present) {
      yield* Effect.logInfo(
        "The Attempt's checkout is gone from its Worker's machine; nothing is left to reconcile",
        { attemptId: attempt.attemptId, worker: attempt.worker, host: place.host, worktree },
      );
      return "gone" satisfies RecoveredLeftovers;
    }
    const retained = yield* reconcileCheckout(attempt, place, record.salvage, commitAuthor);
    yield* Ref.set(stays, retained);
    return "found" satisfies RecoveredLeftovers;
  }, Effect.scoped);

  /**
   * Checks that a reattached Attempt's parent task was created for this checkout and that the
   * checkout still exists, then stops the children left from before the restart. Returns the
   * parent's RunSpec.
   */
  const takeOver = Effect.fn(span("takeOver"))(function* (
    request: CheckoutRequest,
    place: AttemptPlace,
  ) {
    const worktree = place.form.layout.worktree;
    yield* Effect.annotateCurrentSpan({
      attemptId: request.attemptId,
      worker: request.worker,
      host: place.host,
      worktree,
    });
    const { cwd, spec } = yield* session.storedRequest(request.attemptId);
    if (cwd !== worktree)
      return yield* ExecutorOperationError.make({
        operation: "prepare",
        message: `The reattached attempt's checkout isn't on the machine of this ${label} worker`,
        cause: new Error(cwd),
      });
    if (!(yield* place.commands.exists("prepare", worktree)))
      return yield* ExecutorOperationError.make({
        operation: "prepare",
        message: "The reattached attempt's checkout no longer exists",
        cause: new Error(worktree),
      });
    yield* place.stop("prepare");
    return spec;
  });

  /**
   * Releases a prepared checkout: stops the children, then closes the checkout scope, which
   * salvages and removes the checkout, then completes `salvaged`. If the stop fails, the
   * checkout stays, `salvaged` is `None`, and `keep` is set.
   */
  const releaseWorkspace = Effect.fn(span("releaseWorkspace"))(
    function* (
      request: CheckoutRequest,
      place: AttemptPlace,
      handles: {
        readonly salvaged: Deferred.Deferred<Option.Option<AttemptSalvage>, AttemptFailure>;
        readonly keep: Ref.Ref<boolean>;
      },
      resource: { readonly provisioned: ProvisionedWorktree; readonly scope: Scope.Closeable },
      exit: Exit.Exit<unknown, unknown>,
    ) {
      yield* Effect.annotateCurrentSpan({
        attemptId: request.attemptId,
        worker: request.worker,
        host: place.host,
      });
      yield* place.stop("cleanup");
      yield* Scope.close(resource.scope, exit);
      const salvage = yield* Effect.exit(resource.provisioned.salvaged);
      yield* Deferred.done(handles.salvaged, salvage);
    },
    (effect, request, place, handles) =>
      effect.pipe(
        Effect.tapError((error) =>
          Effect.logError("Remote termination failed; Attempt checkout retained for recovery", {
            attemptId: request.attemptId,
            worker: request.worker,
            host: place.host,
            worktree: place.form.layout.worktree,
            message: error.message,
          }).pipe(Effect.andThen(Ref.set(handles.keep, true))),
        ),
        Effect.ignore,
        // Completes the salvage result if the stop failed before the checkout scope closed.
        Effect.andThen(Deferred.succeed(handles.salvaged, Option.none())),
      ),
  );

  const prepareIn = Effect.fn(span("prepare"))(function* (
    request: CheckoutRequest,
    admit: Effect.Effect<AttemptPlace, ExecutorError, Scope.Scope>,
  ) {
    yield* Effect.annotateCurrentSpan({
      attemptId: request.attemptId,
      worker: request.worker,
      repository: request.repository,
      loop: request.loop,
      permissions: request.permissions,
      reattach: request.reattach,
    });
    const place = yield* admit;
    const { form, host } = place;
    const { layout } = form;
    yield* Effect.annotateCurrentSpan({ host });
    yield* Effect.logInfo(
      request.reattach
        ? `Reattaching the Attempt to its ${label} checkout`
        : `Preparing ${label} Attempt workspace`,
      {
        attemptId: request.attemptId,
        worker: request.worker,
        host,
        repository: request.repository,
        revision: request.revision,
        loop: request.loop,
        permissions: request.permissions,
        worktree: layout.worktree,
      },
    );

    /** Set when the checkout must stay: it is kept, or its children may still run in it. */
    const keep = yield* Ref.make(false);
    // A checkout kept after a failed stop never closes its scope, so its salvage result is
    // completed by `releaseWorkspace` instead of by the checkout finalizer.
    const salvaged = yield* Deferred.make<Option.Option<AttemptSalvage>, AttemptFailure>();
    // Added before the access is acquired, so it runs after the checkout's release and after the
    // access is released.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const salvage = (yield* Deferred.isDone(salvaged))
          ? yield* Effect.exit(Deferred.await(salvaged)).pipe(Effect.asSome)
          : Option.none();
        const stays =
          (yield* Ref.get(keep)) ||
          Option.match(salvage, {
            // Preparation failed before it held the checkout. A reattached checkout existed
            // before, with the Attempt's work, and a later recovery salvages it.
            onNone: () => request.reattach,
            onSome: (exit) =>
              Exit.isFailure(exit) || Option.exists(exit.value, ({ _tag }) => _tag !== "Pushed"),
          });
        yield* place.dispose(stays);
      }),
    );

    // A reattachment takes over its checkout before any access is acquired.
    const reattached = request.reattach
      ? yield* takeOver(request, place).pipe(Effect.asSome)
      : Option.none<AttemptChannel.RunSpec>();
    const brain = Option.match(reattached, {
      onNone: () => request.agent.brain,
      onSome: (spec) => spec.agent.brain,
    });

    const acquire = Effect.gen(function* () {
      const access = yield* place.access.prepare(brain);
      const git = accessGit(access, request.commitAuthor);
      const ops: WorkspaceOps<ExecutorError> = {
        ensureRoots: place.commands.makeDirectories(layout.roots),
        removePath: place.commands.remove,
        cacheExists: place.commands.exists("prepare", layout.cache),
        promoteStaging: place.commands.rename(layout.staging, layout.cache),
        git,
        checkout: form.operations(git),
      };
      const checkout = Option.match(reattached, {
        onNone: () => provisionWorktree({ request, url: form.url, host, layout, ops }),
        onSome: (spec) =>
          reattachWorktree({
            request,
            host,
            layout,
            ops,
            spec,
            confirmStop: session
              .stopForRecovery(keptCheckoutRecovery(request))
              .pipe(Effect.tapError(() => Ref.set(keep, true))),
          }),
      });
      const { provisioned } = yield* Effect.acquireRelease(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const scope = yield* Scope.make();
            // No child can exist before preparation succeeds, so a partial checkout is always
            // rolled back; only a completed checkout gets the guarded release.
            const provisioned = yield* restore(checkout).pipe(
              Scope.provide(scope),
              Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
            );
            return { provisioned, scope };
          }),
        ),
        (resource, exit) => releaseWorkspace(request, place, { salvaged, keep }, resource, exit),
        { interruptible: true },
      );
      return { provisioned, access };
    });
    const { provisioned, access } = yield* form.sharesCache && !request.reattach
      ? clones.withLock(request.repository)(acquire)
      : acquire;

    const { workspace } = provisioned;
    const { spec } = workspace;
    yield* prepareOutputs(inCheckout("prepare", place, access));
    yield* Effect.logInfo(`${label} Attempt workspace ready`, {
      attemptId: request.attemptId,
      worker: request.worker,
      host,
      repository: request.repository,
      baseCommit: spec.baseCommit,
      resume: Option.map(spec.resume, ({ ref }) => ref),
      reattach: request.reattach,
      worktree: layout.worktree,
    });
    const keeping = (kept: Effect.Effect<void>) => Ref.set(keep, true).pipe(Effect.andThen(kept));
    return {
      workspace,
      launch: (io: AttemptChannel.Sink) =>
        Effect.scoped(
          Effect.gen(function* () {
            // The RunSpec's brain, also on a reattachment.
            const children = yield* access.children(spec, io);
            return yield* session.launch(workspace, io, {
              host: children.host,
              machine: children.machine,
              environment: childEnvironment(
                children.environment,
                request.commitAuthor,
                provisioned.gitHooks,
              ),
              gatewayCredential: children.gatewayCredential,
              harvest: (windows, handoff) =>
                harvestFacts(spec, harvestCommand("launch", place, access), windows, handoff).pipe(
                  Effect.mapError((error) =>
                    InfraFailure.make({
                      message: `Can't harvest the attempt's checkout: ${error.message}`,
                      cause: error,
                    }),
                  ),
                ),
              readOutputs: readOutputs(spec, inCheckout("launch", place, access), crypto),
              harvestComments: (windows) =>
                harvestPostedComments(spec, harvestCommand("launch", place, access), windows),
              harvestKeptComments: (windows) => recoveryComments(place)(spec, windows),
              keepForReattach: keeping(provisioned.keepForReattach),
              keepUntilStopped: keeping(provisioned.keepUntilStopped),
              reconcileKept: (record) => reconcileKept(request, place, record),
            });
          }),
        ),
      salvaged: Deferred.await(salvaged),
      recordSalvage: provisioned.recordSalvage,
    } satisfies AcquiredAttempt;
  });

  /**
   * Prepares `request`'s checkout, or reattaches it to its checkout, at the place that `admit`
   * returns, in the caller's scope. `admit` runs the kind's refusals and probes first. If a
   * reattachment can't be prepared, cancels its parent task so the engine retries on a new
   * Attempt.
   */
  const prepare = (
    request: CheckoutRequest,
    admit: Effect.Effect<AttemptPlace, ExecutorError, Scope.Scope>,
  ) => session.prepare(prepareIn(request, admit), request);

  return {
    prepare,
    recover,
    cancel: session.cancel,
    drain: session.drain,
    intervene: session.intervene,
    isLive: session.isLive,
    outcome: session.outcome,
  } as const;
});
