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
import { childEnvironment } from "../child-environment.ts";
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
  CheckoutDisposition,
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
interface CheckoutLayout {
  readonly cache: string;
  /** Where a new cached clone is cloned before it is moved to `cache`. */
  readonly staging: string;
  readonly worktree: string;
  /** The directories that hold the cached clones and the checkouts. */
  readonly roots: ReadonlyArray<string>;
}

/**
 * Runs git with `args`, which carry their own `--git-dir` or `-C`, and returns its standard output.
 * Fails with an `ExecutorError` that names the command if it can't run or exits with a nonzero code.
 */
export type CheckoutGit = (
  operation: "prepare" | "cleanup",
  args: ReadonlyArray<string>,
) => Effect.Effect<string, ExecutorError>;

/** The commands at an Attempt's place that need no repository access. */
export interface PlaceCommands {
  /** Runs git at the place without access. */
  readonly git: CheckoutGit;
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
interface ChildLaunch {
  readonly host: ChildHost;
  /** The provider's ID of a machine created for the Attempt, or `None`. */
  readonly machine: Option.Option<MachineId>;
  /** The children's environment, before the commit identity and the hooks path are added. */
  readonly environment: Record<string, string>;
  readonly gatewayCredential: Effect.Effect<Option.Option<GatewayCredentialKind>>;
}

/**
 * The Attempt's repository access, held until its scope closes. Each command refreshes the access
 * first, runs with its environment, and has the access scrubbed from its output. Each command
 * returns its standard output, or fails with an `ExecutorError` that names the command if it can't
 * run or exits with a nonzero code.
 */
export interface CheckoutAccess {
  /**
   * Runs `command` in the Attempt's checkout. `limit` is the limit on each output stream, in
   * bytes; `None` is no limit.
   */
  readonly inCheckout: (
    operation: ExecutorOperation,
    command: string,
    args: ReadonlyArray<string>,
    limit: Option.Option<number>,
  ) => Effect.Effect<string, ExecutorError>;
  /** Runs git at the place, like `CheckoutGit`, with `author` as the author and committer. */
  readonly git: (
    operation: "prepare" | "cleanup",
    args: ReadonlyArray<string>,
    author: BotAccount,
  ) => Effect.Effect<string, ExecutorError>;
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
   * Disposes of the place after a release or a recovery, once its access is released, with what
   * became of the checkout. Called again when a kept checkout is reconciled.
   */
  readonly dispose: (checkout: CheckoutDisposition) => Effect.Effect<void>;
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

  /** Returns the command runner in the checkout that `outputs.ts` takes. */
  const inCheckout =
    (operation: ExecutorOperation, access: CheckoutAccess) =>
    (command: string, args: ReadonlyArray<string>, maxOutputBytes?: number) =>
      access.inCheckout(operation, command, args, Option.fromUndefinedOr(maxOutputBytes));

  const harvestCommand =
    (operation: ExecutorOperation, access: CheckoutAccess) =>
    (command: "git" | "gh", args: ReadonlyArray<string>) =>
      access.inCheckout(operation, command, args, Option.none()).pipe(Effect.map(lines));

  const accessGit =
    (access: CheckoutAccess, author: BotAccount): CheckoutGit =>
    (operation, args) =>
      access.git(operation, args, author);

  const recoveryComments =
    (place: AttemptPlace): PostedCommentsHarvest =>
    (spec, windows) =>
      Effect.scoped(
        Effect.gen(function* () {
          const access = yield* place.access.cleanup;
          return yield* harvestPostedComments(spec, harvestCommand("cleanup", access), windows);
        }),
      );

  /** The span and log fields of the checkout of `attempt` at `place`. */
  const fieldsOf = (
    attempt: Pick<AttemptRecovery, "attemptId" | "worker">,
    place: AttemptPlace,
  ) => ({
    attemptId: attempt.attemptId,
    worker: attempt.worker,
    host: place.host,
    worktree: place.form.layout.worktree,
  });

  /** Logs what became of the checkout at `place`, then disposes of the place. */
  const disposeOf = (
    attempt: Pick<AttemptRecovery, "attemptId" | "worker">,
    place: AttemptPlace,
    checkout: CheckoutDisposition,
  ) =>
    CheckoutDisposition.$match(checkout, {
      Removed: () =>
        Effect.logInfo(
          "Disposing of the Attempt's place; its checkout is gone",
          fieldsOf(attempt, place),
        ),
      Kept: ({ reason }) =>
        Effect.logInfo("Disposing of the Attempt's place; its checkout stays", {
          ...fieldsOf(attempt, place),
          reason,
        }),
    }).pipe(Effect.andThen(place.dispose(checkout)));

  /**
   * Stops the children in `attempt`'s checkout, salvages it with new access, records the salvage
   * through `record`, and removes the checkout once its work is pushed. An Attempt that succeeded
   * or whose Loop has read permissions has nothing to salvage, so its checkout is removed without
   * access. Returns what became of the checkout. See `recoverWorktree`.
   */
  const reconcileCheckout = Effect.fn(span("reconcileCheckout"))(function* <E, A>(
    attempt: AttemptRecovery,
    place: AttemptPlace,
    record: RecoverySink<E>["salvage"],
    commitAuthor: Effect.Effect<BotAccount, A>,
  ) {
    const fields = fieldsOf(attempt, place);
    const { worktree } = fields;
    yield* Effect.annotateCurrentSpan(fields);
    const disposition = yield* Ref.make<CheckoutDisposition>(CheckoutDisposition.Removed());
    const recording = (salvage: AttemptSalvage) =>
      record(salvage).pipe(
        Effect.andThen(
          salvage._tag === "Pushed"
            ? Effect.void
            : Ref.set(disposition, CheckoutDisposition.Kept({ reason: "unpreserved-work" })),
        ),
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
      yield* reconcile(place.commands.git);
      return CheckoutDisposition.Removed();
    }
    const author = yield* commitAuthor;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const access = yield* place.access.cleanup;
        yield* place.stop("cleanup");
        yield* reconcile(accessGit(access, author));
      }),
    );
    return yield* Ref.get(disposition);
  });

  /**
   * Reconciles the checkout that the launch of `request` kept while its parent task's stop was
   * unconfirmed, then disposes of the place. Does nothing else if the checkout is gone.
   */
  const reconcileKept = Effect.fn(span("reconcileKept"))(function* (
    request: CheckoutRequest,
    place: AttemptPlace,
    record: AttemptChannel.Sink["salvage"],
  ) {
    const fields = fieldsOf(request, place);
    yield* Effect.annotateCurrentSpan(fields);
    if (!(yield* place.commands.exists("cleanup", fields.worktree))) {
      yield* Effect.logInfo("The kept checkout is gone; nothing to reconcile", fields);
      return yield* disposeOf(request, place, CheckoutDisposition.Removed());
    }
    const checkout = yield* reconcileCheckout(
      keptCheckoutRecovery(request),
      place,
      record,
      Effect.succeed(request.commitAuthor),
    );
    yield* disposeOf(request, place, checkout);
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
    const fields = fieldsOf(attempt, place);
    yield* Effect.annotateCurrentSpan({ host: fields.host, worktree: fields.worktree });
    // Until the recovery decides, the checkout stays for a later one.
    const disposition = yield* Ref.make<CheckoutDisposition>(
      CheckoutDisposition.Kept({ reason: "recovery" }),
    );
    yield* Effect.addFinalizer(() =>
      Ref.get(disposition).pipe(Effect.flatMap((checkout) => disposeOf(attempt, place, checkout))),
    );
    const present = listed && (yield* place.commands.exists("cleanup", fields.worktree));
    yield* session.recoverPostedComments(
      attempt,
      present ? Option.some(recoveryComments(place)) : Option.none(),
      record,
    );
    if (!present) {
      yield* Effect.logInfo(
        "The Attempt's checkout is gone from its Worker's machine; nothing is left to reconcile",
        fields,
      );
      yield* Ref.set(disposition, CheckoutDisposition.Removed());
      return "gone" satisfies RecoveredLeftovers;
    }
    const checkout = yield* reconcileCheckout(attempt, place, record.salvage, commitAuthor);
    yield* Ref.set(disposition, checkout);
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
    const fields = fieldsOf(request, place);
    const { worktree } = fields;
    yield* Effect.annotateCurrentSpan(fields);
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
   * salvages and removes the checkout and completes `disposition`, then completes `salvaged`. If
   * the stop fails, the checkout stays, `salvaged` is `None`, and `disposition` is `Kept`.
   */
  const releaseWorkspace = Effect.fn(span("releaseWorkspace"))(
    function* (
      request: CheckoutRequest,
      place: AttemptPlace,
      handles: {
        readonly salvaged: Deferred.Deferred<Option.Option<AttemptSalvage>, AttemptFailure>;
        readonly disposition: Deferred.Deferred<CheckoutDisposition>;
      },
      resource: { readonly provisioned: ProvisionedWorktree; readonly scope: Scope.Closeable },
      exit: Exit.Exit<unknown, unknown>,
    ) {
      yield* Effect.annotateCurrentSpan(fieldsOf(request, place));
      yield* place.stop("cleanup");
      yield* Scope.close(resource.scope, exit);
      const salvage = yield* Effect.exit(resource.provisioned.salvaged);
      yield* Deferred.done(handles.salvaged, salvage);
    },
    (effect, request, place, handles) =>
      effect.pipe(
        Effect.tapError((error) =>
          Effect.logError("Remote termination failed; Attempt checkout retained for recovery", {
            ...fieldsOf(request, place),
            message: error.message,
          }).pipe(
            Effect.andThen(
              Deferred.succeed(
                handles.disposition,
                CheckoutDisposition.Kept({ reason: "unconfirmed-stop" }),
              ),
            ),
          ),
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

    // Completed by `releaseWorkspace` if a failed stop keeps the checkout scope open.
    const salvaged = yield* Deferred.make<Option.Option<AttemptSalvage>, AttemptFailure>();
    // Completed by the checkout's release, or by `releaseWorkspace` if a failed stop keeps the
    // checkout scope open.
    const disposition = yield* Deferred.make<CheckoutDisposition>();
    // Runs after the checkout's release and after the access is released. Without a release, a
    // reattached checkout stays for a later recovery and a new Attempt has no checkout.
    yield* Effect.addFinalizer(() =>
      Deferred.poll(disposition).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.succeed(
                request.reattach
                  ? CheckoutDisposition.Kept({ reason: "recovery" })
                  : CheckoutDisposition.Removed(),
              ),
            onSome: (released) => released,
          }),
        ),
        Effect.flatMap((checkout) => disposeOf(request, place, checkout)),
      ),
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
        onNone: () => provisionWorktree({ request, url: form.url, host, layout, ops, disposition }),
        onSome: (spec) =>
          reattachWorktree({
            request,
            host,
            layout,
            ops,
            spec,
            disposition,
            confirmStop: session.stopForRecovery(keptCheckoutRecovery(request)),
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
        (resource, exit) =>
          releaseWorkspace(request, place, { salvaged, disposition }, resource, exit),
        { interruptible: true },
      );
      return { provisioned, access };
    });
    const { provisioned, access } = yield* form.sharesCache && !request.reattach
      ? clones.withLock(request.repository)(acquire)
      : acquire;

    const { workspace } = provisioned;
    const { spec } = workspace;
    yield* prepareOutputs(inCheckout("prepare", access));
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
                harvestFacts(spec, harvestCommand("launch", access), windows, handoff).pipe(
                  Effect.mapError((error) =>
                    InfraFailure.make({
                      message: `Can't harvest the attempt's checkout: ${error.message}`,
                      cause: error,
                    }),
                  ),
                ),
              readOutputs: readOutputs(spec, inCheckout("launch", access), crypto),
              harvestComments: (windows) =>
                harvestPostedComments(spec, harvestCommand("launch", access), windows),
              harvestKeptComments: (windows) => recoveryComments(place)(spec, windows),
              keepForReattach: provisioned.keepForReattach,
              keepUntilStopped: provisioned.keepUntilStopped,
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
