import { CHILD_KILL_SCRIPT, type RemoteHost } from "@usine/agents/child-host";
import type { BrainSpec, Harness } from "@usine/core/agent/brain";
import type { AttemptId } from "@usine/core/attempt";
import { InfraFailure } from "@usine/core/attempt/failure";
import type { AttemptRecovery } from "@usine/core/attempt/salvage";
import type * as AttemptChannel from "@usine/core/attempt/channel";
import type { LoopPermissions } from "@usine/core/loop";
import { type CommitSha, type RepositoryName, safeSegment } from "@usine/core/repository";
import type { WriterAccount, WorkerName } from "@usine/core/worker";
import { AttemptRuntime } from "@usine/durable/attempt-runtime";
import { Effect, Option, Ref, Scope, SynchronizedRef } from "effect";
import {
  type AttemptPlace,
  checkoutLifecycleFor,
  type CheckoutAccess,
  type CheckoutForm,
  linkedWorktreeCheckout,
  linkedWorktreeForm,
  type PlaceCommands,
  type PreparationAccess,
  type RecoveredPlace,
} from "../checkout/checkout.ts";
import {
  type CheckoutRequest,
  Executor,
  type ExecutorError,
  type ExecutorOperation,
  ExecutorOperationError,
  WorkerCapabilityError,
} from "../executor.ts";
import { refusingImage, verifyHarnessReadiness } from "../harness-preflight.ts";
import { classifyDiskFull } from "../disk-full.ts";
import { commitIdentity } from "../child-environment.ts";
import { cacheDirectoryName, type CheckoutOps } from "../provision.ts";
import { AccessRefused } from "../reattachment.ts";
import {
  type AttemptContainer,
  type AttemptIsolation,
  attemptContainerName,
  containerCheckoutMarker,
  type ContainerSettings,
} from "./container.ts";
import { workerLeftoversFor } from "./leftovers.ts";
import { workerWatchesFor } from "./liveness.ts";
import type { RemoteAccess, RemoteGrant, RemoteMachine, RemoteWorker } from "./machine.ts";
import { abandonedWorktreeSweepFor } from "./sweep.ts";

/** A script that writes `$2` to the file `$1`, creating its directory, and makes it executable. */
const WRITE_EXECUTABLE_SCRIPT = String.raw`
set -e
mkdir -p "$(dirname "$1")"
printf '%s' "$2" > "$1"
chmod 755 "$1"
`.trim();

/**
 * A script that creates the checkout `$1` as its own repository at commit `$4`: objects come from
 * the cached clone `$2` through an alternate, and missing blobs from the partial-clone remote
 * `$3`. The checkout writes only its own directory, so the cached clone can be read-only.
 */
const STANDALONE_CHECKOUT_SCRIPT = String.raw`
set -e
git init -q "$1"
printf '%s\n' "$2/objects" > "$1/.git/objects/info/alternates"
git -C "$1" config core.repositoryformatversion 1
git -C "$1" config extensions.partialClone origin
git -C "$1" remote add origin "$3"
git -C "$1" config remote.origin.promisor true
git -C "$1" config remote.origin.partialclonefilter blob:none
git -C "$1" checkout -q --detach "$4"
`.trim();

/** A script that removes the checkout `$1`, then its container marker `$2`. */
const REMOVE_CHECKOUT_SCRIPT = 'rm -rf "$1" && rm -f "$2"';

/** A script that removes everything inside the directory `$1` and keeps the directory. */
const EMPTY_DIRECTORY_SCRIPT = 'find "$1" -mindepth 1 -maxdepth 1 -exec rm -rf {} +';

/** The commands of one Attempt in its checkout, and the shell they run in. */
interface CheckoutHost {
  readonly isolation: AttemptIsolation;
  /** Returns the shell for commands in the checkout, starting the Attempt's container on first use. */
  readonly shell: Effect.Effect<RemoteHost, ExecutorError>;
  /** Restarts a stopped container before salvage, after the Attempt's commands end. */
  readonly salvageShell: Effect.Effect<RemoteHost, ExecutorError>;
  /** Enables recording container kills before removal; recovery alone doesn't record them. */
  readonly recordOutOfMemory: (record: AttemptChannel.Sink["outOfMemory"]) => Effect.Effect<void>;
}

/** The Attempt that a place on a machine is for. */
interface RemoteAttempt {
  readonly attemptId: AttemptId;
  readonly worker: WorkerName;
  readonly repository: RepositoryName;
  readonly permissions: LoopPermissions;
}

/** How a place on a machine runs commands in its checkout, and what becomes of it. */
interface RemotePlaceOptions {
  /** Returns how commands run in the checkout. */
  readonly isolation: Effect.Effect<AttemptIsolation, ExecutorError>;
  /** Checks the request's brain through `shell`, in the Attempt's container. */
  readonly probe: (shell: RemoteHost) => Effect.Effect<void, ExecutorError>;
  readonly dispose: AttemptPlace["dispose"];
}

/**
 * Returns the executor for Workers accessed over SSH. Each Attempt is coordinated in this
 * process, and each child runs on the machine as one SSH command with a pid file next
 * to the worktree, or inside the Attempt's container. `worker` provides the machine, preflight,
 * isolation, and repository access.
 */
export const remoteExecutorFor = <M extends RemoteMachine>(worker: RemoteWorker<M>) =>
  Effect.gen(function* () {
    const { commands, containers, label } = worker;
    const span = (name: string) => `${worker.spanPrefix}.${name}`;
    const abandonedWorktrees = yield* abandonedWorktreeSweepFor(commands);
    const workerLeftovers = yield* workerLeftoversFor(commands, worker.machineFor, worker.reclaim);
    const lifecycle = yield* checkoutLifecycleFor({
      spanPrefix: worker.spanPrefix,
      label,
      interruptGrace: worker.interruptGrace,
    });
    const runtime = yield* AttemptRuntime;
    const workerWatches = yield* workerWatchesFor(commands);
    const attemptMachine =
      worker.attemptMachine ??
      ((name: WorkerName, _attemptId: AttemptId, _reattach: boolean) => worker.machineFor(name));
    const leftoversOf = (attempt: AttemptRecovery) =>
      worker.leftovers === undefined
        ? workerLeftovers(attempt.worker).pipe(Effect.asSome)
        : worker.leftovers(attempt, workerLeftovers(attempt.worker));
    const recovered = worker.recovered ?? (() => Effect.void);
    const checkoutHeld = worker.checkoutHeld ?? (() => Effect.void);
    /** Returns `removal` that records the checkout of `attemptId` as gone once it succeeds. */
    const removing = <A, E, R>(attemptId: AttemptId, removal: Effect.Effect<A, E, R>) =>
      Effect.tap(removal, () => checkoutHeld(attemptId, false));

    const cachePath = (machine: M, repository: RepositoryName) =>
      `${machine.workerDirectory}/repos/${cacheDirectoryName(repository)}`;
    const worktreePath = (machine: M, attemptId: AttemptId) =>
      `${machine.workerDirectory}/attempts/${safeSegment(attemptId)}`;

    const stopChildren = Effect.fn(span("stopChildren"))(function* (
      operation: ExecutorOperation,
      machine: M,
      worktree: string,
      attemptId: AttemptId,
      isolation: AttemptIsolation,
    ) {
      const host = machine.shell.destination;
      yield* Effect.annotateCurrentSpan({ host, worktree, isolation: isolation._tag });
      if (isolation._tag === "Container")
        return yield* containers.stopChildren(
          operation,
          machine.shell,
          attemptContainerName(attemptId),
          worktree,
          isolation.settings.runtime,
        );
      const outcome = yield* commands.run(operation, machine.shell, "sh", [
        "-c",
        CHILD_KILL_SCRIPT,
        "sh",
        worktree,
      ]);
      yield* Effect.logInfo("Confirmed no child of the Attempt runs on the Worker's machine", {
        host,
        worktree,
        children: outcome.trim().split("\n"),
      });
    });

    /**
     * Returns how commands run in `attemptId`'s existing checkout at `worktree`: in its container
     * if the container marker, which no container can reach, records one, or as the SSH user if
     * it records none. Nothing in the checkout decides, since an Attempt can change it. Fails if
     * the Worker's `isolation` can't run the checkout that way: a container's checkout on a
     * machine without Docker, or a checkout from before Docker, as the SSH user who can now use
     * Docker.
     */
    const isolationOfCheckout = Effect.fn(span("isolationOfCheckout"))(function* (
      operation: ExecutorOperation,
      machine: M,
      attemptId: AttemptId,
      worktree: string,
      isolation: AttemptIsolation,
    ) {
      if (!worker.runsContainers) return isolation;
      const host = machine.shell.destination;
      yield* Effect.annotateCurrentSpan({ host, worktree, isolation: isolation._tag });
      const contained = yield* containers.marked(
        operation,
        machine.shell,
        containerCheckoutMarker(machine.workerDirectory, attemptId),
      );
      if (contained === (isolation._tag === "Container")) return isolation;
      const message = contained
        ? `The checkout ${worktree} was mounted in an attempt container, and the machine no longer has a container runtime, so usine runs no command in it as the SSH user. Install Podman or Docker, or salvage and remove the checkout by hand.`
        : `The checkout ${worktree} is from before the machine used containers, and the machine now requires containers, so usine runs no command in it as that user. Salvage and remove the checkout by hand.`;
      yield* Effect.logError("Refused to run commands in the checkout", {
        attemptId,
        host,
        worktree,
        contained,
        message,
      });
      return yield* ExecutorOperationError.make({
        operation,
        message,
        cause: new Error(contained ? "container marker without a runtime" : "no container marker"),
      });
    });

    /**
     * Returns the container of an Attempt, which mounts its checkout, the paths of `access`, and
     * the login files of `logins`.
     */
    const containerSpec = (
      machine: M,
      settings: ContainerSettings,
      attempt: {
        readonly attemptId: AttemptId;
        readonly worker: WorkerName;
        readonly repository: RepositoryName;
      },
      worktree: string,
      access: RemoteAccess,
      logins: ReadonlyArray<Harness>,
    ): AttemptContainer => ({
      _tag: "Attempt",
      name: attemptContainerName(attempt.attemptId),
      settings,
      worker: attempt.worker,
      attemptId: attempt.attemptId,
      workerDirectory: machine.workerDirectory,
      worktree,
      readOnly: [cachePath(machine, attempt.repository), ...access.readOnlyPaths],
      writable: access.writableMounts,
      logins,
      environment: access.environment,
      secrets: access.secrets,
    });

    /**
     * Returns where the Attempt's commands in its checkout run. In a container, the container
     * starts on first use in `scope` and is removed when `scope` closes.
     */
    const checkoutHostFor = Effect.fn(span("checkoutHost"))(function* (
      operation: ExecutorOperation,
      scope: Scope.Scope,
      machine: M,
      attempt: Parameters<typeof containerSpec>[2],
      worktree: string,
      access: RemoteAccess,
      isolation: AttemptIsolation,
      logins: ReadonlyArray<Harness>,
    ) {
      if (isolation._tag === "SharedUser") {
        const shell = Effect.succeed(access.shell);
        const shared: CheckoutHost = {
          isolation,
          shell,
          salvageShell: shell,
          recordOutOfMemory: () => Effect.void,
        };
        return shared;
      }
      const started = yield* SynchronizedRef.make(Option.none<RemoteHost>());
      const spec = containerSpec(machine, isolation.settings, attempt, worktree, access, logins);
      const marker = containerCheckoutMarker(machine.workerDirectory, attempt.attemptId);
      const memory = yield* containers.trackMemory(machine.shell, spec);
      const shell = SynchronizedRef.modifyEffect(started, (current) =>
        Option.match(current, {
          onSome: (shell) => Effect.succeed([shell, current] as const),
          onNone: () =>
            containers.mark(operation, machine.shell, marker).pipe(
              Effect.andThen(containers.start(operation, machine.shell, spec)),
              // Added after the start's removal, so it runs before it.
              Effect.tap(() => Effect.addFinalizer(() => memory.recordKills())),
              Scope.provide(scope),
              Effect.map((shell) => [shell, Option.some(shell)] as const),
            ),
        }),
      );
      const contained: CheckoutHost = {
        isolation,
        shell,
        salvageShell: yield* Effect.cached(Effect.tap(shell, () => memory.ensureRunning)),
        recordOutOfMemory: memory.recordTo,
      };
      return contained;
    });

    /**
     * Runs git on the machine with the Attempt's repository access and `author` as the author and
     * committer, refreshing the credential first if it's about to expire.
     */
    const accessGit =
      (
        operation: ExecutorOperation,
        access: RemoteAccess,
        author: WriterAccount,
        shell: Effect.Effect<RemoteHost, ExecutorError> = Effect.succeed(access.shell),
      ) =>
      (args: ReadonlyArray<string>) => {
        const environment = { ...access.gitEnvironment, ...commitIdentity(author) };
        return access.refresh.pipe(
          Effect.andThen(shell),
          Effect.flatMap((on) =>
            commands.run(operation, on, "git", args, { environment, scrub: access.scrub }),
          ),
        );
      };

    /**
     * Removes a container's checkout at `worktree` from the machine, then its container marker.
     * It holds no registration in the cached clone.
     */
    const removeStandalone = (
      operation: "prepare" | "cleanup",
      machine: M,
      attemptId: AttemptId,
      worktree: string,
    ) =>
      Effect.asVoid(
        commands.run(operation, machine.shell, "sh", [
          "-c",
          REMOVE_CHECKOUT_SCRIPT,
          "sh",
          worktree,
          containerCheckoutMarker(machine.workerDirectory, attemptId),
        ]),
      );

    /**
     * Returns the checkout operations of an Attempt in its own container: a standalone repository
     * that borrows the cached clone's objects, with every git command run in the container.
     */
    const containerCheckout = (
      attemptId: AttemptId,
      machine: M,
      access: RemoteAccess,
      layout: { readonly cache: string; readonly worktree: string },
      url: string,
      checkout: CheckoutHost,
      author: WriterAccount,
    ): CheckoutOps<ExecutorError> => {
      const { cache, worktree } = layout;
      const inContainer = (
        operation: ExecutorOperation,
        command: string,
        args: ReadonlyArray<string>,
      ) =>
        access.refresh.pipe(
          // The only cleanup command in the checkout is the salvage's git.
          Effect.andThen(operation === "cleanup" ? checkout.salvageShell : checkout.shell),
          Effect.flatMap((shell) =>
            commands.run(operation, shell, command, args, {
              environment: { ...access.gitEnvironment, ...commitIdentity(author) },
              scrub: access.scrub,
            }),
          ),
        );
      return {
        add: (commit: CommitSha) =>
          commands
            .run("prepare", machine.shell, "mkdir", ["-p", worktree])
            .pipe(
              Effect.andThen(
                inContainer("prepare", "sh", [
                  "-c",
                  STANDALONE_CHECKOUT_SCRIPT,
                  "sh",
                  worktree,
                  cache,
                  url,
                  commit,
                ]),
              ),
              Effect.asVoid,
            ),
        // The container mounts the directory itself, so only its contents go.
        discard: Effect.asVoid(
          commands.run("prepare", machine.shell, "sh", [
            "-c",
            EMPTY_DIRECTORY_SCRIPT,
            "sh",
            worktree,
          ]),
        ),
        git: (operation, args) => inContainer(operation, "git", args),
        writeExecutable: (target, content) =>
          Effect.asVoid(
            inContainer("prepare", "sh", ["-c", WRITE_EXECUTABLE_SCRIPT, "sh", target, content]),
          ),
        remove: (cleanup) =>
          cleanup(
            "worktree-directory",
            removing(attemptId, removeStandalone("cleanup", machine, attemptId, worktree)),
          ),
      };
    };

    /** Returns `ops` whose removal records the checkout as gone once its directory is removed. */
    const linkedCheckout = (
      attemptId: AttemptId,
      ops: CheckoutOps<ExecutorError>,
    ): CheckoutOps<ExecutorError> => ({
      ...ops,
      remove: (cleanup) =>
        ops.remove((resource, effect) =>
          cleanup(
            resource,
            resource === "worktree-directory" ? removing(attemptId, effect) : effect,
          ),
        ),
    });

    /**
     * Returns the place of `attempt` on `machine`: its checkout under the Worker directory, in
     * which commands run as `options.isolation` returns.
     */
    const placeOn = (
      machine: M,
      attempt: RemoteAttempt,
      options: RemotePlaceOptions & {
        /** Returns the access grant for the Attempt's repository. */
        readonly grant: Effect.Effect<RemoteGrant<M>, ExecutorError>;
      },
    ): AttemptPlace => {
      const { attemptId } = attempt;
      const { isolation } = options;
      const cache = cachePath(machine, attempt.repository);
      const worktree = worktreePath(machine, attemptId);
      const layout = {
        cache,
        staging: `${cache}.cloning`,
        worktree,
        roots: [`${machine.workerDirectory}/repos`, `${machine.workerDirectory}/attempts`],
      };
      const url = worker.repositoryUrl(machine, attempt.repository);
      const placeCommands: PlaceCommands = {
        git: (operation, args) => commands.run(operation, machine.shell, "git", args),
        exists: (operation, path) =>
          Effect.gen(function* () {
            const inspected = yield* commands.inspect(operation, machine.shell, "test", [
              "-d",
              path,
            ]);
            if (inspected.exitCode === 0) return true;
            if (inspected.exitCode === 1) return false;
            return yield* ExecutorOperationError.make({
              operation,
              message:
                path === cache
                  ? `Can't inspect the cached clone on worker "${attempt.worker}"`
                  : operation === "prepare"
                    ? "Can't inspect the reattached attempt's checkout"
                    : "Can't inspect the recovery checkout",
              cause: new Error(inspected.stderr.trim()),
            });
          }),
        makeDirectories: (paths) =>
          Effect.asVoid(commands.run("prepare", machine.shell, "mkdir", ["-p", ...paths])),
        remove: (operation, path) =>
          Effect.asVoid(commands.run(operation, machine.shell, "rm", ["-rf", path])),
        rename: (from, to) =>
          Effect.asVoid(commands.run("prepare", machine.shell, "mv", [from, to])),
        writeExecutable: (path, content) =>
          Effect.asVoid(
            commands.run("prepare", machine.shell, "sh", [
              "-c",
              WRITE_EXECUTABLE_SCRIPT,
              "sh",
              path,
              content,
            ]),
          ),
      };

      /** Returns the runner of commands in the checkout, through `checkout`, with `access`. */
      const inCheckout =
        (access: RemoteAccess, checkout: CheckoutHost): CheckoutAccess["inCheckout"] =>
        (operation, command, args, limit) =>
          checkout.shell.pipe(
            Effect.flatMap((shell) =>
              access.refresh.pipe(
                Effect.andThen(
                  commands.run(operation, shell, command, args, {
                    maxOutputBytes: Option.getOrUndefined(limit),
                    cwd: worktree,
                    environment: access.environment,
                    scrub: access.scrub,
                  }),
                ),
              ),
            ),
          );

      const preparation = Effect.fnUntraced(function* (brain: BrainSpec) {
        const current = yield* isolation;
        const grant = yield* options.grant;
        // Credentials are scoped to the Attempt, not the checkout, so they are released exactly
        // once even when checkout cleanup is skipped.
        const access = yield* grant.acquire(
          attemptId,
          attempt.worker,
          attempt.permissions,
          machine,
          "prepare",
          Option.some(brain),
        );
        // Forked before the checkout's release is registered, so the container is removed after
        // the release salvages the checkout in it.
        const preparationScope = yield* Effect.scope;
        const containerScope = yield* Scope.fork(preparationScope);
        const credentialRoute = worker.credentialRoute(machine, brain);
        const checkout = yield* checkoutHostFor(
          "prepare",
          containerScope,
          machine,
          attempt,
          worktree,
          access,
          current,
          credentialRoute === "host-login" ? [brain.harness] : [],
        );
        const prepared: PreparationAccess = {
          scrub: access.scrub,
          inCheckout: inCheckout(access, checkout),
          git: (operation, args, author) => accessGit(operation, access, author)(args),
          checkout: (author) =>
            current._tag === "Container"
              ? containerCheckout(attemptId, machine, access, layout, url, checkout, author)
              : linkedCheckout(
                  attemptId,
                  linkedWorktreeCheckout(placeCommands, layout, (operation, args) =>
                    accessGit(operation, access, author)(args),
                  ),
                ),
          // An Attempt container starts with the checkout, so its probe runs once it exists.
          checkedOut: checkoutHeld(attemptId, true).pipe(
            Effect.andThen(
              current._tag === "Container"
                ? Effect.flatMap(checkout.shell, options.probe)
                : Effect.void,
            ),
          ),
          fields: { harness: brain.harness, credentialRoute },
          children: (spec, io) =>
            Effect.gen(function* () {
              // Uses the RunSpec's brain, including on reattachment. Each child reads the kind
              // when it starts, so a preflight during the Attempt takes effect.
              const gatewayCredential = worker
                .gatewayCredential(machine, spec.agent.brain)
                .pipe(
                  Effect.map((kind) =>
                    Option.orElse(kind, () =>
                      access.apiKeyHarnesses.has(spec.agent.brain.harness)
                        ? Option.some("api-key" as const)
                        : Option.none(),
                    ),
                  ),
                );
              yield* checkout.recordOutOfMemory(io.outOfMemory);
              const shell = yield* checkout.shell.pipe(
                Effect.mapError((error) =>
                  InfraFailure.make({
                    message: `Can't start the attempt's container: ${error.message}`,
                    cause: error,
                  }),
                ),
              );
              yield* workerWatches.watch({
                attemptId,
                worker: attempt.worker,
                shell: machine.shell,
                machine: machine.provisioned,
                probe: machine.probe,
                report: (notice) => runtime.notify(attemptId, notice),
                lost: (reason) =>
                  lifecycle.drain(attemptId, reason).pipe(
                    Effect.tapError((error) =>
                      Effect.logError("Could not drain the attempt after its machine disappeared", {
                        attemptId,
                        worker: attempt.worker,
                        message: error.message,
                      }),
                    ),
                    Effect.ignore,
                  ),
              });
              return {
                host: shell,
                machine: machine.provisioned,
                environment: { ...access.environment },
                gatewayCredential,
              };
            }),
        };
        return prepared;
      });

      const cleanup = Effect.gen(function* () {
        const current = yield* isolation;
        const grant = yield* options.grant;
        const access = yield* grant.acquire(
          attemptId,
          attempt.worker,
          attempt.permissions,
          machine,
          "cleanup",
          Option.none(),
        );
        const checkoutScope = yield* Effect.scope;
        const checkout = yield* checkoutHostFor(
          "cleanup",
          checkoutScope,
          machine,
          attempt,
          worktree,
          access,
          current,
          [],
        );
        const cleaning: CheckoutAccess = {
          scrub: access.scrub,
          inCheckout: inCheckout(access, checkout),
          git: (operation, args, author) =>
            accessGit(operation, access, author, checkout.shell)(args),
        };
        return cleaning;
      });

      const linked = linkedWorktreeForm(placeCommands, { layout, url, sharesCache: true });
      const form: CheckoutForm = {
        ...linked,
        remove: (git) =>
          Effect.flatMap(isolation, (current) =>
            removing(
              attemptId,
              current._tag === "Container"
                ? removeStandalone("cleanup", machine, attemptId, worktree)
                : linked.remove(git),
            ),
          ),
        // Without access, nothing starts the Attempt's container, so the one from before the
        // restart is removed with the checkout.
        removeWithoutAccess: Effect.flatMap(isolation, (current) =>
          current._tag === "Container"
            ? removing(attemptId, removeStandalone("cleanup", machine, attemptId, worktree)).pipe(
                Effect.andThen(
                  containers
                    .temporaryDirectoryOf(machine.workerDirectory, current.settings, attemptId)
                    .pipe(
                      Effect.flatMap((temporaryDirectory) =>
                        containers.remove(
                          machine.shell,
                          attemptContainerName(attemptId),
                          current.settings,
                          temporaryDirectory,
                        ),
                      ),
                    ),
                ),
              )
            : removing(attemptId, linked.removeWithoutAccess),
        ),
      };

      return {
        host: machine.shell.destination,
        commands: placeCommands,
        access: { prepare: preparation, cleanup },
        stop: (operation) =>
          Effect.gen(function* () {
            const current = yield* isolation;
            // A reattachment refuses a checkout that `current` can't run commands in.
            if (operation === "prepare")
              yield* isolationOfCheckout("prepare", machine, attemptId, worktree, current);
            yield* stopChildren(operation, machine, worktree, attemptId, current);
          }),
        form,
        dispose: options.dispose,
      };
    };

    /**
     * Runs the remote refusals and checks of `request`, and returns its place on the Attempt's
     * machine. A new Attempt's machine must have room for its checkout.
     */
    const admit = Effect.fnUntraced(function* (request: CheckoutRequest) {
      if (request.permissions === "read" && Option.isSome(worker.readOnlyAccessGap)) {
        const message = `${label} worker "${request.worker}" can't run loop "${request.loop}", which has permissions: read. ${worker.readOnlyAccessGap.value}.`;
        yield* Effect.logWarning("Refused an Attempt that needs read-only repository access", {
          attemptId: request.attemptId,
          worker: request.worker,
          loop: request.loop,
          permissions: request.permissions,
          message,
        });
        return yield* WorkerCapabilityError.make({
          worker: request.worker,
          capability: "credentials",
          message,
          cause: AccessRefused.make({ message: worker.readOnlyAccessGap.value }),
        });
      }
      const grant = yield* worker.grantFor(request.repository);
      const machine = yield* attemptMachine(request.worker, request.attemptId, request.reattach);
      // Runs last, after the checkout's release and the access's.
      yield* Effect.addFinalizer(
        () => worker.released?.(request.attemptId, machine) ?? Effect.void,
      );
      const found = yield* worker.isolation(machine);
      const isolation =
        request.reattach || worker.beforeCheckout === undefined
          ? found
          : yield* worker.beforeCheckout(machine, found);
      const { brain } = request.agent;
      const ready = (shell: RemoteHost) =>
        verifyHarnessReadiness(
          request.worker,
          machine.provisioned,
          [brain],
          worker.harnessProbe(machine, shell),
        );
      const image = isolation._tag === "Container" ? worker.attemptImage?.(machine) : undefined;
      const probe = (shell: RemoteHost) =>
        image === undefined ? ready(shell) : refusingImage(ready(shell), image, brain);
      // An Attempt container doesn't exist yet, so its probe runs once the checkout is prepared.
      if (isolation._tag === "SharedUser") yield* probe(machine.shell);
      yield* abandonedWorktrees.sweep(
        request.attemptId,
        request.worker,
        machine.shell,
        machine.workerDirectory,
      );
      const place = placeOn(machine, request, {
        isolation: Effect.succeed(isolation),
        grant: Effect.succeed(grant),
        probe,
        // The machine is released by the finalizer above.
        dispose: () => Effect.void,
      });
      return { ...place, fields: { isolation: isolation._tag } } satisfies AttemptPlace;
    });

    /** Returns the place of `attempt` on its machine, or `None` if the machine is gone. */
    const locate = Effect.fnUntraced(function* (attempt: AttemptRecovery) {
      const located = yield* leftoversOf(attempt);
      if (Option.isNone(located)) {
        yield* Effect.logInfo("The Attempt's machine is gone; nothing is left to reconcile", {
          attemptId: attempt.attemptId,
          worker: attempt.worker,
        });
        return Option.none<RecoveredPlace>();
      }
      const { machine, checkouts } = located.value;
      const worktree = worktreePath(machine, attempt.attemptId);
      const present = yield* Ref.make(false);
      const isolation = yield* Effect.cached(
        worker
          .isolation(machine)
          .pipe(
            Effect.flatMap((current) =>
              isolationOfCheckout("cleanup", machine, attempt.attemptId, worktree, current),
            ),
          ),
      );
      const place = placeOn(machine, attempt, {
        isolation,
        grant: worker.grantFor(attempt.repository),
        // A recovery prepares no checkout.
        probe: () => Effect.void,
        dispose: (checkout) =>
          Effect.gen(function* () {
            const succeeded = checkout._tag === "Removed" || checkout.reason !== "recovery";
            yield* recovered(attempt, succeeded);
            const gone =
              succeeded && !(yield* Ref.get(present)) && Option.isNone(machine.provisioned);
            yield* worker.released?.(attempt.attemptId, machine, gone) ?? Effect.void;
          }),
      });
      return Option.some<RecoveredPlace>({
        place,
        // Checks the cached listing first to avoid an SSH round trip per persisted Attempt.
        checkout: (checkouts.has(worktree)
          ? place.commands.exists("cleanup", worktree)
          : Effect.succeed(false)
        ).pipe(
          Effect.tap((held) =>
            Ref.set(present, held).pipe(Effect.andThen(checkoutHeld(attempt.attemptId, held))),
          ),
        ),
        // A machine created for the Attempt stays until its release, so a later recovery visits
        // it again. A long-lived machine keeps nothing of the Attempt outside its checkout:
        // listing its leftovers reclaimed whatever else no Attempt holds.
        leftover: Option.isSome(machine.provisioned),
      });
    });

    return Executor.of({
      kind: worker.kind,
      recover: (attempt, record, commitAuthor) =>
        lifecycle.recover(attempt, record, commitAuthor, locate(attempt)),
      cancel: lifecycle.cancel,
      intervene: lifecycle.intervene,
      isLive: (attemptId) =>
        lifecycle
          .isLive(attemptId)
          .pipe(
            Effect.tap((live) => (live ? abandonedWorktrees.reattaching(attemptId) : Effect.void)),
          ),
      outcome: lifecycle.outcome,
      preflight: worker.preflight,
      maxReattachMinutes: lifecycle.maxReattachMinutes,
      prepare: (request, retry) =>
        classifyDiskFull(request.worker, lifecycle.prepare(request, admit(request), retry)),
      sweep: worker.sweep ?? Effect.void,
    });
  });
