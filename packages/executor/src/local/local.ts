import { workerLeftoversFor } from "./leftovers.ts";
import { sweepCredentials } from "./credentials.ts";
import { failedTo, localPlacesFor } from "./place.ts";
import { LocalProcess } from "@usine/agents/child-host";
import { Harnesses } from "@usine/agents/harness/node";
import type { BrainSpec } from "@usine/core/agent/brain";
import type { RepositoryName } from "@usine/core/repository";
import { InstanceDirectory } from "@usine/core/instance";
import type { AttemptRuntime } from "@usine/durable/attempt-runtime";
import { Effect, FileSystem, Layer, Option, Path, Result } from "effect";
import type { Digest } from "effect/crypto";
import { ChildProcessSpawner } from "effect/process";
import { platform, totalmem } from "node:os";
import { allowlistedEnvironment } from "../child-command.ts";
import { HOST_ENVIRONMENT_ALLOWLIST } from "../child-environment.ts";
import { checkoutLifecycleFor } from "../checkout/checkout.ts";
import {
  CheckoutRequest,
  CodeHost,
  Executor,
  fullPreflight,
  type PreflightImage,
  logPreflightFailure,
  WorkerCapabilityError,
} from "../executor.ts";
import {
  agentsHarnessProbe,
  type HarnessProbe,
  verifyHarnessReadiness,
} from "../harness-preflight.ts";
import {
  SwapOnDemand,
  verifyLinuxMemory,
  verifyWorkerMemory,
  WorkerMemory,
} from "../memory-preflight.ts";
import { isCacheDirectoryName } from "../provision.ts";

export type { HarnessProbe } from "../harness-preflight.ts";

export interface LocalExecutorOptions {
  /** The directory for local Worker caches and Attempt checkouts. */
  readonly instanceDirectory: InstanceDirectory;
  /** Returns the fetch URL for `repository`, for example a local mirror. Defaults to `CodeHost.cloneUrl`. */
  readonly repositoryUrl?: (repository: RepositoryName) => string;
  /** The timeout for the parent task's cancellation, then separately for the Attempt to finish. Defaults to two seconds. */
  readonly interruptGrace?: Parameters<typeof Effect.timeoutOption>[1];
  /** Defaults to the `@usine/agents/preflight` checks, which send no prompt. */
  readonly harnessReadiness?: HarnessProbe;
}

const makeLocalExecutor = (options: LocalExecutorOptions) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const harnesses = yield* Harnesses;
    const baseEnvironment = yield* allowlistedEnvironment(HOST_ENVIRONMENT_ALLOWLIST);
    const harnessReadiness =
      options.harnessReadiness ??
      agentsHarnessProbe(harnesses, LocalProcess.make(), baseEnvironment);
    const workersRoot = path.join(options.instanceDirectory, ".usine", "workers");
    const credentialsRoot = path.join(options.instanceDirectory, ".usine", "credentials");
    // No Attempt runs yet, so every credential folder is a leftover of an earlier process.
    yield* sweepCredentials(credentialsRoot).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Could not remove the Attempt credentials that an earlier process left", {
          root: credentialsRoot,
          message: error.message,
        }),
      ),
      Effect.ignore,
    );
    const { onHost, placeFor } = yield* localPlacesFor({
      workersRoot,
      credentialsRoot,
      repositoryUrl: options.repositoryUrl ?? (yield* CodeHost).cloneUrl,
      baseEnvironment,
    });
    const lifecycle = yield* checkoutLifecycleFor({
      spanPrefix: "LocalExecutor",
      label: "local",
      interruptGrace: options.interruptGrace ?? "2 seconds",
    });

    // Startup only prunes worktree registrations whose directories are gone; recovery removes
    // checkouts. Unknown leftovers and checkouts awaiting reattachment stay on disk.
    const sweepAbandonedWorktrees = Effect.fn("LocalExecutor.sweepAbandonedWorktrees")(
      function* () {
        if (!(yield* fileSystem.exists(workersRoot))) return;
        const workers = yield* fileSystem.readDirectory(workersRoot);
        for (const worker of workers) {
          const reposRoot = path.join(workersRoot, worker, "repos");
          if (yield* fileSystem.exists(reposRoot)) {
            const entries = yield* fileSystem.readDirectory(reposRoot);
            let pruned = 0;
            let skipped = 0;
            let failed = 0;
            for (const entry of entries) {
              if (!isCacheDirectoryName(entry)) {
                yield* Effect.logDebug("Skipping a non-cache entry during the local cache sweep", {
                  worker,
                  host: "local",
                  entry,
                });
                skipped += 1;
                continue;
              }
              const result = yield* onHost("cleanup", "git", [
                "--git-dir",
                path.join(reposRoot, entry),
                "worktree",
                "prune",
              ]).pipe(
                Effect.tapError((error) =>
                  Effect.logWarning("Could not prune a bare cache during the sweep", {
                    worker,
                    host: "local",
                    cache: entry,
                    message: error.message,
                  }),
                ),
                Effect.result,
              );
              if (Result.isSuccess(result)) {
                pruned += 1;
              } else {
                failed += 1;
              }
            }
            yield* Effect.logInfo("Local cache sweep completed", {
              worker,
              host: "local",
              pruned,
              skipped,
              failed,
            });
          }
        }
      },
    );
    yield* sweepAbandonedWorktrees().pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Abandoned-worktree sweep failed; continuing", {
          message: String(error),
        }),
      ),
      Effect.ignore,
    );

    const workerLeftovers = yield* workerLeftoversFor(workersRoot);

    const preflight = Effect.fn("LocalExecutor.preflight")(function* (
      worker: CheckoutRequest["worker"],
      brains: ReadonlyArray<BrainSpec>,
      maxConcurrentAttempts: number,
      _image?: PreflightImage,
      decisions: ReadonlyArray<BrainSpec> = [],
    ) {
      yield* Effect.annotateCurrentSpan({ worker, host: "local", maxConcurrentAttempts });
      const gitVersion = (yield* onHost("preflight", "git", ["--version"])).trim();
      if (!gitVersion.startsWith("git version ")) {
        return yield* WorkerCapabilityError.make({
          worker,
          capability: "toolchain",
          message: `Worker "${worker}" returned an unrecognized Git version`,
          cause: new Error(gitVersion),
        });
      }
      // macOS has no /proc/meminfo and adds swap files as memory runs short.
      yield* platform() === "darwin"
        ? verifyWorkerMemory(
            worker,
            maxConcurrentAttempts,
            WorkerMemory.make({ totalBytes: totalmem(), swap: SwapOnDemand.make({}) }),
          )
        : verifyLinuxMemory(
            worker,
            maxConcurrentAttempts,
            onHost("preflight", "cat", ["/proc/meminfo"]),
          );
      const models = yield* verifyHarnessReadiness(
        worker,
        Option.none(),
        brains,
        harnessReadiness,
        { decisions },
      );
      yield* Effect.logInfo("Worker preflight verified", {
        worker,
        host: "local",
        gitVersion,
      });
      return { ...fullPreflight, models };
    }, logPreflightFailure);

    return Executor.of({
      kind: "local",
      recover: (attempt, record, commitAuthor) =>
        lifecycle.recover(
          attempt,
          record,
          commitAuthor,
          Effect.gen(function* () {
            const place = placeFor(attempt);
            const { worktree } = place.form.layout;
            const listed = yield* workerLeftovers(attempt.worker).pipe(
              Effect.mapError(failedTo("cleanup", "Can't list the local checkouts")),
            );
            return Option.some({
              place,
              checkout: listed.has(worktree)
                ? place.commands.exists("cleanup", worktree)
                : Effect.succeed(false),
              leftover: false,
            });
          }),
        ),
      cancel: lifecycle.cancel,
      intervene: lifecycle.intervene,
      isLive: lifecycle.isLive,
      outcome: lifecycle.outcome,
      preflight,
      maxReattachMinutes: lifecycle.maxReattachMinutes,
      prepare: (request, retry) =>
        lifecycle.prepare(
          request,
          verifyHarnessReadiness(
            request.worker,
            Option.none(),
            [request.agent.brain],
            harnessReadiness,
          ).pipe(Effect.as(placeFor(request))),
          retry,
        ),
      sweep: Effect.void,
    });
  });

/**
 * The executor for the local machine. Each Attempt runs in its own checkout, coordinated in this
 * process (`AttemptRuntime`), so a live Attempt reattaches after an orchestrator restart. Requires Node.
 */
export const layer = (
  options: LocalExecutorOptions,
): Layer.Layer<
  Executor,
  never,
  | AttemptRuntime
  | Harnesses
  | CodeHost
  | Digest.Digest
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
> => Layer.effect(Executor, makeLocalExecutor(options));
