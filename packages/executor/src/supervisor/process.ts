// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's FileSystem can't clone a tree by its blocks.
import { constants } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's FileSystem can't clone a tree by its blocks.
import { cp } from "node:fs/promises";
import { LocalProcess } from "@usine/agents/child-host";
import { admitSupervisor } from "@usine/agents/harness";
import { Harnesses } from "@usine/agents/harness/node";
import { WorkingDirectory } from "@usine/agents/runtime";
import {
  type SeatRequest,
  type SupervisorRolePlacement,
  SupervisorSeat,
  type SupervisorTools,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import type { BrainSpec, Harness } from "@usine/core/agent/brain";
import type { WorkerName } from "@usine/core/worker";
import { Cache, Effect, Exit, FileSystem, Option, Result } from "effect";
import { harnessDefaults } from "../child-environment.ts";
import { agentsHarnessProbe } from "../harness-preflight.ts";
import { stageAttachments } from "./attachments.ts";
import { confinedDirectory } from "./confine.ts";
import { conversationKey } from "./names.ts";

/** How the supervisor's harness runs as a process of this host, with the login that is here. */
export interface ProcessSeatOptions {
  /** Names the login lock that the harness's sessions here share. */
  readonly worker: WorkerName;
  /** The directory that holds each conversation's working directory. */
  readonly root: string;
  /** Returns the complete environment of a harness here, without usine's defaults. */
  readonly environment: (
    harness: Harness,
  ) => Effect.Effect<Readonly<Record<string, string>>, SupervisorUnavailable>;
  readonly placement: SupervisorRolePlacement;
  readonly tools: SupervisorTools;
}

/** How long a passed preflight, and a failed one, stands before the next status read checks again. */
const READY_FOR = "5 minutes";
const REFUSED_FOR = "30 seconds";

/**
 * Copies the tree at `from` to `to`, sharing its blocks where the filesystem can clone
 * them, as APFS, Btrfs, and XFS can, and copying them elsewhere. Copies links as they are. A
 * failure says that usine can't do `action`.
 */
export const copyTree = (
  from: string,
  to: string,
  action = "copy the source into the conversation's directory",
) =>
  Effect.tryPromise({
    try: () =>
      cp(from, to, {
        recursive: true,
        errorOnExist: true,
        force: false,
        verbatimSymlinks: true,
        mode: constants.COPYFILE_FICLONE,
      }),
    catch: (cause) =>
      SupervisorUnavailable.make({
        message: `Can't ${action}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

/**
 * Opens supervisor seats as processes of this host, with the harness's own login. A conversation's
 * working directory under `root` stays the same across its turns, and holds a copy of the turn's
 * source while the turn runs. The harness keeps its own saved sessions. `brainUnavailable` runs the
 * preflight that local attempts run.
 */
export const processSeats = Effect.fn("SupervisorProcess.make")(function* (
  options: ProcessSeatOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const harnesses = yield* Harnesses;
  const placement = options.placement === "computer" ? "computer" : "local";

  const check = Effect.fn("SupervisorProcess.check")(function* (brain: BrainSpec) {
    yield* Effect.annotateCurrentSpan({
      harness: brain.harness,
      model: brain.model,
      worker: options.worker,
    });
    const admitted = admitSupervisor(
      harnesses.catalog,
      brain,
      "host-login",
      options.tools,
      options.placement,
    );
    if (Result.isFailure(admitted))
      return Option.some(SupervisorUnavailable.make({ message: admitted.failure.message }));
    const readiness = yield* options.environment(brain.harness).pipe(
      Effect.flatMap((environment) =>
        agentsHarnessProbe(harnesses, LocalProcess.make(), environment, { placement })(brain, {
          worker: options.worker,
          machine: Option.none(),
          modelPolicy: "refuse-unlisted",
        }),
      ),
      Effect.map((result) =>
        result._tag === "HarnessReady" ? Option.none<string>() : Option.some(result.message),
      ),
      Effect.catch((error) => Effect.succeedSome(error.message)),
    );
    if (Option.isSome(readiness))
      yield* Effect.logWarning("The supervisor's harness failed its preflight on this host", {
        harness: brain.harness,
        model: brain.model,
        reason: readiness.value,
      });
    else
      yield* Effect.logInfo("The supervisor's harness passed its preflight on this host", {
        harness: brain.harness,
        model: brain.model,
      });
    return Option.map(readiness, (message) => SupervisorUnavailable.make({ message }));
  });
  const checks = yield* Cache.makeWith(check, {
    capacity: 16,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && Option.isNone(exit.value) ? READY_FOR : REFUSED_FOR,
  });

  /** The conversations whose turn holds their working directory. */
  const held = new Set<string>();

  const open = Effect.fn("SupervisorProcess.open")(function* (request: SeatRequest) {
    yield* Effect.annotateCurrentSpan({
      conversation: request.conversation,
      harness: request.harness,
      sources: request.sources.length,
    });
    const environment = yield* options.environment(request.harness);
    const key = conversationKey(request.conversation);
    yield* Effect.acquireRelease(
      Effect.suspend(() => {
        if (!held.has(key)) return Effect.sync(() => held.add(key));
        return Effect.logWarning("Another turn of this supervisor conversation is running", {
          conversation: request.conversation,
        }).pipe(
          Effect.andThen(
            Effect.fail(
              SupervisorUnavailable.make({
                message: "Another turn of this supervisor conversation is running",
              }),
            ),
          ),
        );
      }),
      () => Effect.sync(() => held.delete(key)),
    );
    const cwd = `${options.root}/${key}/workspace`;
    yield* confinedDirectory(fs, options.root, cwd);
    // A harness that keeps its sessions in the working directory, as Pi does, keeps them in
    // `.usine`; everything else there is the turn's.
    const clear = fs.readDirectory(cwd).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(
          entries.filter((entry) => entry !== ".usine"),
          (entry) => fs.remove(`${cwd}/${entry}`, { recursive: true, force: true }),
          { discard: true },
        ),
      ),
      Effect.mapError((error) =>
        SupervisorUnavailable.make({
          message: `Can't clear the conversation's directory: ${error.message}`,
        }),
      ),
    );
    yield* clear;
    yield* Effect.addFinalizer(() =>
      clear.pipe(
        Effect.andThen(
          Effect.logInfo("Removed the source of a supervisor turn on this host", {
            conversation: request.conversation,
          }),
        ),
        Effect.catch((error) =>
          Effect.logWarning("Could not remove the source of a supervisor turn on this host", {
            conversation: request.conversation,
            message: error.message,
          }),
        ),
      ),
    );
    yield* stageAttachments(fs, cwd, request);
    for (const source of request.sources) {
      const owner = source.repository.slice(0, source.repository.indexOf("/"));
      yield* confinedDirectory(fs, options.root, `${cwd}/${owner}`);
      yield* copyTree(source.directory, `${cwd}/${source.repository}`);
    }
    const restored = Option.exists(request.saved, (saved) => saved.cwd === cwd);
    // A session that ran in another directory, such as a container's, starts again here.
    const session = Option.match(request.saved, {
      onNone: () => "new" as const,
      onSome: () => (restored ? ("reopened" as const) : ("restarted" as const)),
    });
    yield* Effect.logInfo("Opened a supervisor turn on this host", {
      conversation: request.conversation,
      harness: request.harness,
      worker: options.worker,
      sources: request.sources.length,
      session,
    });
    return SupervisorSeat.make({
      host: LocalProcess.make(),
      worker: options.worker,
      cwd: WorkingDirectory.make(cwd),
      environment: { ...environment, ...harnessDefaults },
      credential: "host-login",
      placement: options.placement,
      tools: options.tools,
      restored,
    });
  });

  return {
    brainUnavailable: (brain: BrainSpec) => Cache.get(checks, brain),
    /** Has the next `brainUnavailable` of each brain run the preflight again. */
    forgetChecks: Cache.invalidateAll(checks),
    open,
  };
});
