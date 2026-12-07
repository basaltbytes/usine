import { LocalProcess } from "@usine/agents/child-host";
import type { AttemptId } from "@usine/core/attempt";
import type { LoopPermissions } from "@usine/core/loop";
import { type RepositoryName, safeSegment } from "@usine/core/repository";
import type { WorkerName } from "@usine/core/worker";
import { Effect, FileSystem, Option, Path, type PlatformError } from "effect";
import { type ChildProcess, ChildProcessSpawner } from "effect/process";
import { collectCommand, requireSuccess } from "../child-command.ts";
import { commitIdentity } from "../child-environment.ts";
import {
  type AttemptPlace,
  linkedWorktreeCheckout,
  linkedWorktreeForm,
  type PlaceCommands,
  type PreparationAccess,
} from "../checkout/checkout.ts";
import { ExecutorOperationError, type ExecutorOperation } from "../executor.ts";
import { cacheDirectoryName } from "../provision.ts";
import { localCredentialsFor } from "./credentials.ts";

/** Returns the conversion of a failed filesystem call into an `ExecutorOperationError`. */
export const failedTo =
  (operation: ExecutorOperation, message: string) => (cause: PlatformError.PlatformError) =>
    ExecutorOperationError.make({ operation, message, cause });

/** How `execute` runs one command. */
interface Invocation {
  /** The command's whole environment. */
  readonly environment: Record<string, string>;
  /** The directory the command runs in; `None` is this process's. */
  readonly cwd: Option.Option<string>;
  /** The limit on each output stream, in bytes; `None` is no limit. */
  readonly limit: Option.Option<number>;
  /** Removes secrets from the command's output. */
  readonly scrub: (text: string) => string;
}

/** The Attempt that a place is for. */
interface LocalAttempt {
  readonly attemptId: AttemptId;
  readonly worker: WorkerName;
  readonly repository: RepositoryName;
  readonly permissions: LoopPermissions;
}

export interface LocalPlaceOptions {
  /** The directory that holds each local Worker's cached clones and Attempt checkouts. */
  readonly workersRoot: string;
  /** The directory, outside every checkout, that holds each Attempt's credential folder. */
  readonly credentialsRoot: string;
  readonly repositoryUrl: (repository: RepositoryName) => string;
  /** The only process variables that an Attempt's commands receive (ADR 0011). */
  readonly baseEnvironment: Record<string, string>;
}

/**
 * Returns the commands on this host and the place of each local Attempt: its checkout, a linked
 * worktree of its Worker's cached clone, with its credential in a private folder under
 * `credentialsRoot`.
 * Commands receive only `baseEnvironment` and the Attempt's credential, never this process's
 * environment, which contains the App private key (ADR 0011).
 */
export const localPlacesFor = Effect.fn("LocalExecutor.places")(function* (
  options: LocalPlaceOptions,
) {
  const credentials = yield* localCredentialsFor(options.credentialsRoot);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { baseEnvironment } = options;

  /**
   * Runs `command` with `invocation.environment` only, in `invocation.cwd` or this process's
   * directory, and scrubs its output with `invocation.scrub` before it is put in an error or
   * parsed: git can print a token in its diagnostics.
   */
  const execute = Effect.fn("LocalExecutor.executeCommand")(function* (
    operation: ExecutorOperation,
    command: string,
    args: ReadonlyArray<string>,
    invocation: Invocation,
  ) {
    yield* Effect.annotateCurrentSpan({ host: "local", operation });
    const isolated: ChildProcess.CommandOptions = {
      env: invocation.environment,
      extendEnv: false,
    };
    const result = yield* collectCommand(
      spawner,
      operation,
      command,
      args,
      Option.match(invocation.cwd, {
        onNone: () => isolated,
        onSome: (cwd) => ({ ...isolated, cwd }),
      }),
      Option.getOrUndefined(invocation.limit),
    );
    return yield* requireSuccess(operation, "local", command, args, {
      ...result,
      stdout: invocation.scrub(result.stdout),
      stderr: invocation.scrub(result.stderr),
    });
  });

  /** Runs `command` on this host with `baseEnvironment`, without an Attempt's credential. */
  const onHost = Effect.fn("LocalExecutor.run")(function* (
    operation: ExecutorOperation,
    command: string,
    args: ReadonlyArray<string>,
  ) {
    return yield* execute(operation, command, args, {
      environment: baseEnvironment,
      cwd: Option.none(),
      limit: Option.none(),
      scrub: (text) => text,
    });
  });

  const commands: PlaceCommands = {
    git: (operation, args) => onHost(operation, "git", args),
    exists: (operation, target) =>
      fileSystem
        .exists(target)
        .pipe(Effect.mapError(failedTo(operation, `Can't inspect ${target}`))),
    makeDirectories: (directories) =>
      Effect.forEach(
        directories,
        (directory) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(Effect.mapError(failedTo("prepare", `Can't create ${directory}`))),
        { discard: true },
      ),
    remove: (operation, target) =>
      fileSystem
        .remove(target, { recursive: true, force: true })
        .pipe(Effect.mapError(failedTo(operation, `Can't remove ${target}`))),
    rename: (from, to) =>
      fileSystem
        .rename(from, to)
        .pipe(Effect.mapError(failedTo("prepare", `Can't move ${from} to ${to}`))),
    writeExecutable: (target, content) =>
      fileSystem
        .makeDirectory(path.dirname(target), { recursive: true })
        .pipe(
          Effect.andThen(fileSystem.writeFileString(target, content, { mode: 0o755 })),
          Effect.mapError(failedTo("prepare", `Can't write ${target}`)),
        ),
  };

  /** Returns the place of `attempt`: its checkout under its Worker's directory on this host. */
  const placeFor = (attempt: LocalAttempt): AttemptPlace => {
    const workerRoot = path.join(options.workersRoot, attempt.worker);
    const cache = path.join(workerRoot, "repos", cacheDirectoryName(attempt.repository));
    const worktree = path.join(workerRoot, "attempts", safeSegment(attempt.attemptId));
    const layout = {
      cache,
      staging: `${cache}.cloning`,
      worktree,
      roots: [path.dirname(cache), path.dirname(worktree)],
    };
    const access = Effect.gen(function* () {
      const credential = yield* credentials(
        attempt.repository,
        attempt.attemptId,
        attempt.permissions,
        attempt.worker,
        baseEnvironment,
      );
      /** Runs `command` with the credential, refreshed first, and `environment` on top of it. */
      const withCredential = (
        operation: ExecutorOperation,
        command: string,
        args: ReadonlyArray<string>,
        invocation: Pick<Invocation, "cwd" | "limit"> & {
          readonly environment: Record<string, string>;
        },
      ) =>
        credential.refresh().pipe(
          Effect.catchTag("PlatformError", (cause) =>
            cause.pipe(
              failedTo(operation, "Can't write the attempt's credential files"),
              Effect.fail,
            ),
          ),
          Effect.andThen(
            execute(operation, command, args, {
              ...invocation,
              environment: { ...credential.environment, ...invocation.environment },
              scrub: credential.scrub,
            }),
          ),
        );
      const preparation: PreparationAccess = {
        scrub: credential.scrub,
        inCheckout: (operation, command, args, limit) =>
          withCredential(operation, command, args, {
            environment: {},
            cwd: Option.some(worktree),
            limit,
          }),
        git: (operation, args, author) =>
          withCredential(operation, "git", args, {
            environment: commitIdentity(author),
            cwd: Option.none(),
            limit: Option.none(),
          }),
        checkout: (author) =>
          linkedWorktreeCheckout(commands, layout, (operation, args) =>
            preparation.git(operation, args, author),
          ),
        children: () =>
          Effect.succeed({
            host: LocalProcess.make(),
            machine: Option.none(),
            environment: {
              ...credential.environment,
              // Turbo writes its cache next to the git common dir, which for a linked worktree is
              // the bare cache. One cache per Worker, outside the directory the startup sweep
              // treats as cache storage.
              TURBO_CACHE_DIR: path.join(workerRoot, "turbo"),
            },
            // Local Workers have no Gateway; every harness uses its own login.
            gatewayCredential: Effect.succeedNone,
          }),
      };
      return preparation;
    });
    return {
      host: "local",
      commands,
      access: { prepare: () => access, cleanup: access },
      // The children are child processes of this orchestrator, which stops them itself.
      stop: () => Effect.void,
      form: linkedWorktreeForm(commands, {
        layout,
        url: options.repositoryUrl(attempt.repository),
        sharesCache: true,
      }),
      // A local Worker keeps nothing of an Attempt outside its checkout.
      dispose: () => Effect.void,
    };
  };

  return { onHost, placeFor };
});
