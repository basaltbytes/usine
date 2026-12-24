// @effect-diagnostics-next-line nodeBuiltinImport:off
import { constants } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { cp } from "node:fs/promises";
import { LocalProcess } from "@usine/agents/child-host";
import { admitSupervisor } from "@usine/agents/harness";
import { Harnesses } from "@usine/agents/harness/node";
import { WorkingDirectory } from "@usine/agents/runtime";
import {
  type SeatRequest,
  SupervisorPlacement,
  type SupervisorPlacementService,
  SupervisorSeat,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import { InstanceScope, type PermissionGrant, permits } from "@usine/core/access";
import type { BrainSpec } from "@usine/core/agent/brain";
import type { WorkerName } from "@usine/core/worker";
import { Cache, Effect, Exit, FileSystem, Layer, Option, Result } from "effect";
import { allowlistedEnvironment } from "../child-command.ts";
import { HOST_ENVIRONMENT_ALLOWLIST, harnessDefaults } from "../child-environment.ts";
import { agentsHarnessProbe } from "../harness-preflight.ts";
import { stageAttachments } from "./attachments.ts";
import { confinedDirectory } from "./confine.ts";
import { conversationKey } from "./names.ts";

/** Where the supervisor runs on this host, and whose login it shares. */
export interface HostPlacementOptions {
  /** The local worker whose harness logins the supervisor shares, which names their login lock. */
  readonly worker: WorkerName;
  /** The orchestrator directory that holds each conversation's working directory. */
  readonly root: string;
}

/** How long a passed preflight, and a failed one, stands before the next status read checks again. */
const READY_FOR = "5 minutes";
const REFUSED_FOR = "30 seconds";

/**
 * Copies the exported tree at `from` to `to`, sharing its blocks where the filesystem can clone
 * them, as APFS, Btrfs, and XFS can, and copying them elsewhere. Copies links as they are.
 */
const copyTree = (from: string, to: string) =>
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
        message: `Can't copy the source into the conversation's directory: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

/** Why a member who isn't an instance admin can't ask the supervisor on this host. */
const HOST_REFUSAL =
  "On this instance the supervisor runs on its host with the harness's tools. Only instance admins can ask it.";

/**
 * Refuses a member who isn't an instance admin: on this host, a turn's tools run as the
 * orchestrator's user, who can read the instance database and the GitHub App key, and a later
 * turn resumes the session that earlier turns shaped.
 */
const refusalOf = (grants: ReadonlyArray<PermissionGrant>) =>
  permits(grants, "admin", InstanceScope.make())
    ? Option.none()
    : Option.some(SupervisorUnavailable.make({ message: HOST_REFUSAL }));

/**
 * The supervisor on the orchestrator host, as local attempts run: each turn's session runs as a
 * process of this host with the harness's own login and tools, the environment that local attempts
 * get, and the login lock of the local worker `worker`. Only instance admins can post turns. A conversation's working directory under `root`
 * stays the same across its turns, and holds a copy of the turn's source while the turn runs. The
 * harness keeps its own saved sessions. Turns are ready when the harness passes the preflight that
 * local attempts run; nothing needs a container runtime.
 */
export const hostPlacementLayer = (options: HostPlacementOptions) =>
  Layer.effect(
    SupervisorPlacement,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const harnesses = yield* Harnesses;
      const environment = yield* allowlistedEnvironment(HOST_ENVIRONMENT_ALLOWLIST);
      const probe = agentsHarnessProbe(harnesses, LocalProcess.make(), environment);

      const check = Effect.fn("SupervisorHost.check")(function* (brain: BrainSpec) {
        yield* Effect.annotateCurrentSpan({
          harness: brain.harness,
          model: brain.model,
          worker: options.worker,
        });
        const admitted = admitSupervisor(harnesses.catalog, brain, "host-login");
        if (Result.isFailure(admitted))
          return Option.some(SupervisorUnavailable.make({ message: admitted.failure.message }));
        const readiness = yield* probe(brain, {
          worker: options.worker,
          machine: Option.none(),
          readModels: false,
          unlistedModel: "refuse",
        }).pipe(
          Effect.map((result) =>
            result._tag === "HarnessReady" ? Option.none<string>() : Option.some(result.message),
          ),
          Effect.catch((error) => Effect.succeedSome(error.message)),
        );
        if (Option.isSome(readiness))
          yield* Effect.logWarning(
            "The supervisor's harness failed the preflight of local attempts on this host",
            { harness: brain.harness, model: brain.model, reason: readiness.value },
          );
        else
          yield* Effect.logInfo(
            "The supervisor's harness passed the preflight of local attempts on this host",
            { harness: brain.harness, model: brain.model },
          );
        return Option.map(readiness, (message) => SupervisorUnavailable.make({ message }));
      });
      const checks = yield* Cache.makeWith(check, {
        capacity: 16,
        timeToLive: (exit) =>
          Exit.isSuccess(exit) && Option.isNone(exit.value) ? READY_FOR : REFUSED_FOR,
      });

      /** The conversations whose turn holds their working directory. */
      const held = new Set<string>();

      const open = Effect.fn("SupervisorHost.open")(function* (request: SeatRequest) {
        yield* Effect.annotateCurrentSpan({
          conversation: request.conversation,
          harness: request.harness,
          sources: request.sources.length,
        });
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
          tools: "all",
          restored,
        });
      });

      return {
        kind: "host",
        tools: "all",
        refusal: refusalOf,
        unavailable: Effect.succeedNone,
        checked: Effect.succeedNone,
        brainUnavailable: (brain) => Cache.get(checks, brain),
        open,
        // The harness saves its sessions in its own home on this host.
        save: () => Effect.void,
      } satisfies SupervisorPlacementService;
    }),
  );
