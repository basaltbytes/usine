import { ExecShell, type ExecTransport } from "@usine/agents/child-host";
import {
  catalog,
  type CredentialRoute,
  gatewayCredential,
  type HarnessCredential,
} from "@usine/agents/harness";
import { WorkingDirectory } from "@usine/agents/runtime";
import {
  checkWorkspaceSize,
  refusingPlacement,
  runSupervisorTurn,
  type SeatRequest,
  SupervisorPlacement,
  type SupervisorPlacementService,
  SupervisorSeat,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import type { BrainSpec, Harness } from "@usine/core/agent/brain";
import type { ModelProvider } from "@usine/core/agent/provider";
import { type ContainerImage, SupervisorLimits, WorkerName } from "@usine/core/worker";
import { Array as Arr, Effect, FileSystem, Layer, Option, Random, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { bindMount } from "../bind-mount.ts";
import { stageAttachments } from "./attachments.ts";
import {
  containerArguments,
  type ConversationPaths,
  conversationPaths,
  type SandboxCommands,
  unavailableBecause,
} from "./commands.ts";
import { confinedDirectory } from "./confine.ts";
import type { SandboxRuntime } from "./detect.ts";
import { ConversationHomes } from "./homes/homes.ts";
import { conversationKey, type ConversationKey } from "./names.ts";
import { sandboxReadiness, type ReadinessOptions } from "./readiness.ts";
import { MODEL_RELAY_PORT, noModelRoute, relayMain } from "./relay-channel.ts";
import type { ModelRoute, SupervisorRoute } from "./route.ts";
import { keepSessionFiles, recoverSessionFiles } from "./session-files.ts";
import { archiveHome, memoryShortfall, restoreHome, type SandboxContainer } from "./storage.ts";

/** The value of the harness's token variable: the route adds the instance's credential. */
const SANDBOX_TOKEN = "usine-supervisor-sandbox";

/** How long the copy of a conversation's home out of its sandbox may take. */
const SAVE_TIMEOUT = "2 minutes";

/** The arguments of `<runtime> run` that start one turn's sandbox in the background. */
export const sandboxRunArguments = (options: {
  readonly name: string;
  /** The orchestrator's sandbox root, which the container's label names. */
  readonly root: string;
  readonly conversation: string;
  readonly runtime: SandboxRuntime;
  readonly image: ContainerImage;
  readonly paths: ConversationPaths;
  readonly sources: SeatRequest["sources"];
  readonly limits?: SupervisorLimits;
}): ReadonlyArray<string> =>
  containerArguments({
    ...options,
    limits: options.limits ?? SupervisorLimits.make({}),
    mounts: options.sources.map(({ repository, directory }) =>
      bindMount(directory, `${options.paths.workspace}/${repository}`, "readonly"),
    ),
    main: relayMain,
  });

/** Runs each command line with this host's shell, which enters the sandbox with `<runtime> exec`. */
const localTransport = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): ExecTransport => ({
  run: (line, stdin) =>
    spawner
      .spawn(
        ChildProcess.make("sh", ["-c", line], {
          stdin,
          detached: true,
          forceKillAfter: "2 seconds",
        }),
      )
      .pipe(
        Effect.map((handle) => ({
          stdout: handle.stdout.pipe(Stream.orDie),
          stderr: handle.stderr.pipe(Stream.orDie),
          exitCode: handle.exitCode.pipe(Effect.map(Number), Effect.orDie),
        })),
        Effect.orDie,
      ),
});

/** Where the supervisor sandbox keeps conversations, what it runs, and how it reaches the model. */
export interface ContainerSandboxOptions extends Omit<ReadinessOptions, "limits"> {
  readonly limits?: SupervisorLimits;
  /** The instance's model route: through a worker gateway, or from the orchestrator host. */
  readonly route: SupervisorRoute;
}

/** The provider whose slot a supervisor turn's harness calls, and the turn's credential route. */
interface HeldProvider {
  readonly provider: ModelProvider;
  readonly route: CredentialRoute;
}

/**
 * Returns the first of `providers` that `opened` holds a credential for, with the turn's
 * credential route. When it holds none, fails with the reason that `route` gives, or, for a route
 * that can't tell, returns the first provider with the `gateway` route. Logs the choice at info
 * level.
 */
const heldProvider = Effect.fn("SupervisorSandbox.heldProvider")(function* (
  harness: Harness,
  route: SupervisorRoute,
  opened: ModelRoute,
  providers: Arr.NonEmptyReadonlyArray<ModelProvider>,
) {
  yield* Effect.annotateCurrentSpan({ harness });
  const chosen = (held: HeldProvider, message: string) =>
    Effect.annotateCurrentSpan({ slot: held.provider.slot, credentialRoute: held.route }).pipe(
      Effect.andThen(
        Effect.logInfo(message, {
          harness,
          slot: held.provider.slot,
          credentialRoute: held.route,
        }),
      ),
      Effect.as(held),
    );
  for (const provider of providers) {
    const kind = yield* opened.credential(provider.slot);
    if (Option.isSome(kind))
      return yield* chosen(
        {
          provider,
          route: kind.value === "subscription" ? "gateway-subscription" : "gateway-api-key",
        },
        "The supervisor's harness calls a provider slot that the model route holds",
      );
  }
  const missing = yield* route.missing(harness, providers);
  if (Option.isSome(missing)) {
    yield* Effect.logWarning(
      "Supervisor turn refused: the model route holds no credential for the harness",
      { harness, route: route.kind },
    );
    return yield* SupervisorUnavailable.make({ message: missing.value });
  }
  return yield* chosen(
    { provider: providers[0], route: "gateway" },
    "The gateway holds no provider of the supervisor's harness; the harness calls its first provider's slot",
  );
});

/** A turn whose sandbox runs, and whether a save of its state was tried. */
interface OpenTurn {
  readonly conversation: SeatRequest["conversation"];
  readonly key: ConversationKey;
  readonly container: SandboxContainer;
  readonly paths: ConversationPaths;
  readonly sessionFiles: Effect.Success<ReturnType<typeof keepSessionFiles>>;
  saveTried: boolean;
}

/**
 * Opens the sandboxes of supervisor turns, with the harness's model requests sent through
 * `route`. Turns run once the startup check, which runs in the background, passes.
 */
const makeContainerSandbox = Effect.fn("SupervisorSandbox.make")(function* (
  options: ContainerSandboxOptions,
  limits: SupervisorLimits,
) {
  const { route } = options;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const homes = yield* ConversationHomes;
  const transport = localTransport(spawner);
  const { ready, unavailable, changes, checked, recheck } = yield* sandboxReadiness({
    ...options,
    limits,
  });

  /** The harness's credential wiring and the providers it can use, if it has wiring. */
  const credentialOf = (harness: Harness) =>
    Option.flatMap(catalog.get(harness), ({ workerCredential, providers }) =>
      Option.flatMap(workerCredential, (credential) =>
        Arr.isReadonlyArrayNonEmpty(providers)
          ? Option.some({ credential, providers })
          : Option.none(),
      ),
    );

  /**
   * The harness's gateway settings for `provider`'s slot and the credential kind of `route`,
   * pointed at the relay, for the conversation's home.
   */
  const wiringOf = (
    harness: Harness,
    credential: HarnessCredential,
    { provider, route }: HeldProvider,
    paths: ConversationPaths,
  ) => {
    const rendered = credential
      .gatewayWiring(gatewayCredential(route))
      .render(
        `http://127.0.0.1:${MODEL_RELAY_PORT}/${provider.slot}${credential.slotPath}`,
        `${paths.home}/.${harness}`,
      );
    return {
      files: rendered.files,
      environment: { ...rendered.environment, [rendered.tokenVariable]: SANDBOX_TOKEN },
    };
  };

  const running = new Map<string, "active" | "cleanup failed">();
  const holdConversation = (
    { cleanup }: SandboxCommands,
    conversation: string,
    directory: string,
  ) =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        if (running.get(directory) === "active") {
          yield* Effect.logWarning("Another turn of this supervisor conversation is running", {
            conversation,
            directory,
          });
          return yield* SupervisorUnavailable.make({
            message: "Another turn of this supervisor conversation is running",
          });
        }
        running.set(directory, "active");
      }),
      () =>
        cleanup(conversation).pipe(
          Effect.flatMap((removed) => {
            if (removed) running.delete(directory);
            else running.set(directory, "cleanup failed");
            return removed
              ? Effect.logInfo("Released a supervisor conversation", {
                  conversation,
                  directory,
                  container: "removed",
                })
              : Effect.logError("Kept the hold on a supervisor conversation: containers remain", {
                  conversation,
                  directory,
                });
          }),
        ),
    );

  /** The turns whose sandboxes run, by container name. */
  const turns = new Map<string, OpenTurn>();

  /**
   * Checks the files that the orchestrator's own harness process wrote for the conversation, saves
   * the home of `turn` from its sandbox, and then settles those files.
   */
  const saveTurn = Effect.fn("SupervisorSandbox.save")(function* (turn: OpenTurn) {
    yield* Effect.annotateCurrentSpan({
      conversation: turn.conversation,
      container: turn.container.name,
    });
    turn.saveTried = true;
    yield* checkWorkspaceSize(fs, {
      conversation: turn.conversation,
      workspace: turn.paths.workspace,
      limitMib: limits.conversationSizeMib,
    });
    yield* homes
      .save(
        turn.key,
        archiveHome(spawner, turn.container, turn.paths.root, limits.conversationSizeMib),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "HomeStoreError"
            ? SupervisorUnavailable.make({
                message: `Can't save the conversation's home: ${error.message}`,
              })
            : error,
        ),
        Effect.timeoutOrElse({
          duration: SAVE_TIMEOUT,
          orElse: () =>
            Effect.fail(
              SupervisorUnavailable.make({
                message: `Can't save the conversation's home: the copy didn't finish within ${SAVE_TIMEOUT}`,
              }),
            ),
        }),
      );
    yield* turn.sessionFiles.settle;
    yield* Effect.logInfo("Saved a supervisor conversation", {
      conversation: turn.conversation,
      container: turn.container.name,
    });
  });

  const save = (seat: SupervisorSeat) =>
    Option.match(
      Option.fromUndefinedOr(
        seat.host._tag === "ExecShell" ? turns.get(seat.host.container.name) : undefined,
      ),
      {
        onNone: () =>
          Effect.fail(
            SupervisorUnavailable.make({
              message: "Can't save the conversation: its turn's sandbox is closed",
            }),
          ),
        // The next turn reopens the state that the last saved turn left, so it mustn't find this one.
        onSome: (turn) => saveTurn(turn).pipe(Effect.onError(() => turn.sessionFiles.restore)),
      },
    );

  const open = Effect.fn("SupervisorSandbox.open")(function* (request: SeatRequest) {
    yield* Effect.annotateCurrentSpan({
      conversation: request.conversation,
      harness: request.harness,
      sources: request.sources.length,
    });
    const commands = yield* ready.pipe(
      Effect.tapError(({ message }) =>
        Effect.logWarning("Supervisor turn refused: the sandbox isn't ready", {
          conversation: request.conversation,
          reason: message,
        }),
      ),
    );
    const { runtime } = commands;
    const key = conversationKey(request.conversation);
    const paths = conversationPaths(`${options.root}/conversations/${key}`);
    // No sandbox of the conversation writes to its directory while this turn prepares it.
    yield* holdConversation(commands, request.conversation, paths.root);
    if ((yield* commands.listContainers(request.conversation)).length !== 0) {
      yield* Effect.logWarning("A supervisor container remains; refusing a new turn", {
        conversation: request.conversation,
      });
      return yield* SupervisorUnavailable.make({
        message: "A supervisor container remains for this conversation; refusing a new turn",
      });
    }
    // The workspace, and the mount points of the sources in it, exist before they're mounted, even
    // for a turn without sources: Podman refuses a missing mount source, and Docker creates it as
    // its daemon's user. A runtime follows links in a mount source, so none is followed here.
    yield* Effect.forEach(
      [
        paths.workspace,
        ...request.sources.map(({ repository }) => `${paths.workspace}/${repository}`),
      ],
      (directory) => confinedDirectory(fs, options.root, directory),
      { discard: true },
    );
    yield* recoverSessionFiles(fs, request.conversation, paths);
    yield* stageAttachments(fs, paths.workspace, request);
    const written = yield* checkWorkspaceSize(fs, {
      conversation: request.conversation,
      workspace: paths.workspace,
      limitMib: limits.conversationSizeMib,
    });
    const sessionFiles = yield* keepSessionFiles(fs, request.conversation, paths);
    const wired = yield* Option.match(credentialOf(request.harness), {
      onNone: () =>
        Effect.logInfo(
          "The supervisor's harness has no worker credential route; it calls its model from the orchestrator with its own login",
          { harness: request.harness },
        ).pipe(Effect.as(Option.none())),
      onSome: ({ credential: harnessCredential, providers }) =>
        Effect.gen(function* () {
          const opened = yield* route.open.pipe(
            Effect.mapError(unavailableBecause("open the instance's model route")),
          );
          const held = yield* heldProvider(request.harness, route, opened, providers).pipe(
            Effect.catchTag("ModelRouteError", (error) =>
              error.pipe(unavailableBecause("check the instance's model credential"), Effect.fail),
            ),
          );
          return Option.some({
            opened,
            route: held.route,
            wiring: wiringOf(request.harness, harnessCredential, held, paths),
          });
        }),
    });
    const credential: CredentialRoute = Option.match(wired, {
      onNone: () => "host-login",
      onSome: ({ route: held }) => held,
    });
    const relayRoute = Option.match(wired, {
      onNone: () => noModelRoute,
      onSome: ({ opened }) => opened,
    });
    const wiring = Option.map(wired, ({ wiring: rendered }) => rendered);
    const suffix = (yield* Random.nextIntBetween(0, 0xffffffff)).toString(16);
    const container = {
      runtime: runtime.runtime,
      name: `usine-supervisor-${key.slice(0, 40)}-${suffix}`,
    };
    yield* Effect.addFinalizer(() => commands.cleanup(request.conversation).pipe(Effect.asVoid));
    yield* commands.startContainer(
      container.name,
      sandboxRunArguments({
        name: container.name,
        root: options.root,
        conversation: request.conversation,
        runtime,
        image: options.image,
        paths,
        sources: request.sources,
        limits,
      }),
    );
    yield* commands.relay(container.name, relayRoute, request.model);
    yield* commands.verifyLimits(container.name);
    const saved = yield* homes
      .load(key)
      .pipe(Effect.mapError(unavailableBecause("read the conversation's saved home")));
    yield* restoreHome(
      spawner,
      container,
      paths.root,
      saved,
      Option.match(wiring, { onNone: () => [], onSome: ({ files }) => files }),
    );
    const turn: OpenTurn = {
      conversation: request.conversation,
      key,
      container,
      paths,
      sessionFiles,
      saveTried: false,
    };
    turns.set(container.name, turn);
    // Runs before the container's removal, which the finalizers added earlier do.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        turns.delete(container.name);
        if (turn.saveTried) return;
        yield* saveTurn(turn).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not save a supervisor conversation at the end of its turn", {
              conversation: request.conversation,
              message: error.message,
            }),
          ),
        );
      }),
    );
    return SupervisorSeat.make({
      host: yield* Schema.decodeEffect(SupervisorSeat.fields.host)(
        ExecShell.make({ transport, destination: container.name, container }),
      ).pipe(Effect.mapError(unavailableBecause("construct the supervisor seat"))),
      worker: WorkerName.make("supervisor"),
      protocolFrameMib: limits.protocolFrameMib,
      conversationSizeMib: Option.some(limits.conversationSizeMib),
      cwd: WorkingDirectory.make(paths.workspace),
      environment: Option.match(wiring, {
        onNone: () => ({}),
        onSome: ({ environment }) => environment,
      }),
      credential,
      restored: Option.isSome(saved) || written > 0,
    });
  });

  const missingCredential = Effect.fn("SupervisorSandbox.missingCredential")(function* (
    brain: BrainSpec,
  ) {
    yield* Effect.annotateCurrentSpan({ harness: brain.harness, route: route.kind });
    const wiring = credentialOf(brain.harness);
    if (Option.isNone(wiring)) return Option.none();
    const missing = yield* route.missing(brain.harness, wiring.value.providers);
    return Option.map(missing, (message) => SupervisorUnavailable.make({ message }));
  });

  return {
    kind: "container",
    // The read-only container limits every turn to reading, so every member who can post can ask.
    tools: "read",
    refusal: () => Option.none(),
    unavailable,
    changes,
    checked,
    recheck,
    brainUnavailable: missingCredential,
    open,
    run: runSupervisorTurn,
    save,
  } satisfies SupervisorPlacementService;
});

/**
 * The supervisor sandbox as one container per turn, on Podman or Docker on the orchestrator host.
 * The container has no network: a relay inside it carries the harness's model requests over the
 * runtime's exec channel to the orchestrator, which sends them through the instance's model
 * route, a worker gateway or the orchestrator host, which adds the instance's credential. Each
 * repository's source is mounted read-only under the working directory. The harness's home is an in-memory filesystem of `conversation_size_mib`, which each
 * turn restores from `ConversationHomes` and saves back when it ends; no instance file is
 * mounted. While the startup check fails, such as without a container runtime, every turn fails with
 * the reason and usine keeps checking. With limits that leave the harness too little memory, every
 * turn fails until a restart applies other limits.
 */
export const containerSandboxLayer = (options: ContainerSandboxOptions) =>
  Layer.effect(
    SupervisorPlacement,
    Effect.gen(function* () {
      const limits = options.limits ?? SupervisorLimits.make({});
      const shortfall = memoryShortfall(limits);
      if (Option.isNone(shortfall)) return yield* makeContainerSandbox(options, limits);
      const reason = SupervisorUnavailable.make({ message: shortfall.value });
      yield* Effect.logInfo("Supervisor sessions are unavailable on this orchestrator", {
        reason: reason.message,
      });
      return refusingPlacement("container", reason);
    }),
  );
