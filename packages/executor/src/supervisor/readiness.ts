import { SupervisorUnavailable } from "@usine/agents/supervisor";
import { ModelId } from "@usine/core/agent/brain";
import type { ContainerImage, SupervisorLimits } from "@usine/core/worker";
import {
  Deferred,
  type Duration,
  Effect,
  Equal,
  FileSystem,
  Option,
  Random,
  Schedule,
  Stream,
  SubscriptionRef,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import type { ContainerRuntime } from "../remote/runtime.ts";
import {
  containerArguments,
  conversationPaths,
  sandboxCommands,
  type SandboxCommands,
} from "./commands.ts";
import { confinedDirectory } from "./confine.ts";
import { detectSandboxRuntime } from "./detect.ts";
import { prepareImage } from "./image.ts";
import { noNewPrivileges, ROOTLESS_PODMAN_REFUSAL } from "./privileges.ts";
import { checkRelay, noModelRoute, relayMain } from "./relay-channel.ts";
import { archiveHome, removeFuseStorage, restoreHome } from "./storage.ts";

/** How long a turn waits for the startup check before it asks the member to retry. */
const READY_TIMEOUT = "30 seconds";

/** How long usine waits after a failed startup check before it retries. */
const RETRY_INTERVAL = "1 minute";

/** The model that the startup check's relay serves; the check requests none. */
const CHECK_MODEL = ModelId.make("usine-startup-check");

/** How long the startup check's container may take, from its start to its removal. */
const CHECK_TIMEOUT = "2 minutes";

/** The value of the conversation label on the startup check's container. */
const CHECK_CONVERSATION = "usine-startup-check";

/** What the startup check checks, and when. */
export interface ReadinessOptions {
  /** The orchestrator directory that holds each conversation's directory. */
  readonly root: string;
  /** The image of each sandbox, with Node.js, a POSIX shell, tar, and the harness CLIs. */
  readonly image: ContainerImage;
  /** Whether a supervisor is configured, initially and on reload. */
  readonly configured: Stream.Stream<boolean>;
  /** Image pulls have no timeout when omitted. */
  readonly imagePullTimeout?: Duration.Duration | undefined;
  readonly limits: SupervisorLimits;
  /** The container runtime; detected when `None`. */
  readonly runtime: Option.Option<ContainerRuntime>;
}

/** Whether turns can run. */
type Readiness =
  /** The first startup check runs `step`, or waits for a configuration. */
  | { readonly _tag: "Preparing"; readonly step: string }
  | { readonly _tag: "Ready"; readonly commands: SandboxCommands }
  /** The last startup check failed. The next one starts on schedule, or once `retry` completes. */
  | {
      readonly _tag: "Failed";
      readonly reason: SupervisorUnavailable;
      readonly retry: Deferred.Deferred<void>;
    };

const notReady = (step: string) =>
  SupervisorUnavailable.make({
    message: `The supervisor isn't ready yet: usine is ${step}. Retry the turn later.`,
  });

const unavailableWhile = (readiness: Readiness): Option.Option<SupervisorUnavailable> => {
  switch (readiness._tag) {
    case "Preparing":
      return Option.some(notReady(readiness.step));
    case "Ready":
      return Option.none();
    case "Failed":
      return Option.some(readiness.reason);
  }
};

const messageOf = Option.map(({ message }: SupervisorUnavailable) => message);

/**
 * Runs the startup check of the supervisor sandbox in the background, and reports whether turns
 * can run. The check finds the container runtime, removes the containers and FUSE images that
 * earlier processes and checks left, prepares the image, and runs a container with a turn's limits
 * and model relay. A failed check runs again every minute, or as soon as a turn arrives, until one
 * passes.
 * Without a configured supervisor, only the runtime search and the removals run, once. Closing
 * the scope removes the sandbox root's containers.
 */
export const sandboxReadiness = Effect.fn("SupervisorSandbox.readiness")(function* (
  options: ReadinessOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { limits } = options;

  /**
   * The commands of each runtime that can hold containers of the sandbox root: from its detection,
   * the start of a check's container, or the first turn, until a verified removal.
   */
  const uncleared = new Map<ContainerRuntime, SandboxCommands>();

  /**
   * Starts a container with a turn's limits, in-memory home, and model relay, sends a request
   * through the relay, copies a home into the container and back out, and removes the container,
   * so that a host problem fails this check and not a member's turn.
   */
  const checkContainer = Effect.fn("SupervisorSandbox.checkContainer")(
    function* (commands: SandboxCommands) {
      const { runtime } = commands;
      const paths = conversationPaths(`${options.root}/startup-check`);
      yield* confinedDirectory(fs, options.root, paths.workspace);
      const suffix = (yield* Random.nextIntBetween(0, 0xffffffff)).toString(16);
      const container = { runtime: runtime.runtime, name: `usine-supervisor-check-${suffix}` };
      yield* Effect.annotateCurrentSpan({ container: container.name, runtime: runtime.runtime });
      // Covers a check that fails or is interrupted; one that passes verifies the removal below.
      yield* Effect.addFinalizer(() =>
        Effect.map(commands.cleanup(CHECK_CONVERSATION), (removed) => {
          // The sweep before the check left no other container, and no turn runs during a check.
          if (removed) uncleared.delete(runtime.runtime);
        }),
      );
      uncleared.set(runtime.runtime, commands);
      yield* commands.startContainer(
        container.name,
        containerArguments({
          name: container.name,
          root: options.root,
          conversation: CHECK_CONVERSATION,
          runtime,
          image: options.image,
          paths,
          limits,
          mounts: [],
          main: relayMain,
        }),
      );
      // The relay disconnects before the container's removal.
      yield* Effect.gen(function* () {
        const bridge = yield* commands.relay(container.name, noModelRoute, CHECK_MODEL);
        yield* checkRelay(commands.runtimeCommand, runtime.runtime, container.name, bridge);
        yield* commands.verifyLimits(container.name);
        yield* restoreHome(spawner, container, paths.root, Option.none(), [
          [`${paths.home}/check`, "usine startup check\n"],
        ]);
        const archived = yield* Stream.runCollect(
          archiveHome(spawner, container, paths.root, limits.conversationSizeMib),
        );
        yield* restoreHome(
          spawner,
          container,
          paths.root,
          Option.some(Stream.fromIterable(archived)),
          [],
        );
      }).pipe(Effect.scoped);
      if (!(yield* commands.cleanup(CHECK_CONVERSATION)))
        return yield* SupervisorUnavailable.make({
          message: "usine can't remove the check's container",
        });
    },
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: CHECK_TIMEOUT,
      orElse: () =>
        Effect.fail(
          SupervisorUnavailable.make({
            message: `the check didn't finish within ${CHECK_TIMEOUT}`,
          }),
        ),
    }),
    (checking, { runtime }) =>
      Effect.catch(checking, (error) =>
        Effect.gen(function* () {
          const rootlessPodman = runtime.runtime === "podman" && runtime.rootless;
          return yield* SupervisorUnavailable.make({
            message:
              rootlessPodman && (yield* noNewPrivileges)
                ? `Supervisor sessions run in a container, and ${ROOTLESS_PODMAN_REFUSAL}. The startup check failed: ${error.message}`
                : `The supervisor's startup check failed: ${error.message}`,
          });
        }),
      ),
  );

  const readiness = yield* SubscriptionRef.make<Readiness>({
    _tag: "Preparing",
    step: "starting the supervisor's startup check",
  });
  const prepare = (step: string) => SubscriptionRef.set(readiness, { _tag: "Preparing", step });
  /** Reports `step`, unless an earlier check failed: its reason stays until this check ends. */
  const progress = (step: string) =>
    SubscriptionRef.updateSome(readiness, ({ _tag }) =>
      _tag === "Failed" ? Option.none() : Option.some({ _tag: "Preparing" as const, step }),
    );

  /**
   * Removes the root's containers from each runtime in `uncleared`, drops the runtimes on which
   * none remains, and returns the others.
   */
  const sweep = Effect.fn("SupervisorSandbox.sweep")(function* () {
    yield* Effect.annotateCurrentSpan({ root: options.root, runtimes: [...uncleared.keys()] });
    yield* Effect.forEach(
      [...uncleared],
      ([runtime, { cleanup }]) =>
        Effect.gen(function* () {
          if (!(yield* cleanup())) return;
          uncleared.delete(runtime);
          yield* Effect.logInfo("No supervisor container remains on the runtime", { runtime });
        }),
      { concurrency: "unbounded", discard: true },
    );
    return [...uncleared.keys()];
  });
  yield* Effect.addFinalizer(() => sweep());

  /**
   * Finds the container runtime, and removes what earlier processes and checks left on it and on
   * the runtimes found before it that can still hold containers.
   */
  const findRuntime = Effect.fn("SupervisorSandbox.findRuntime")(function* () {
    const runtime = yield* Effect.flatMap(detectSandboxRuntime(options.runtime), Effect.fromResult);
    const commands = yield* sandboxCommands(options.root, limits, runtime);
    uncleared.set(runtime.runtime, commands);
    const remaining = yield* sweep();
    if (remaining.length > 0)
      return yield* SupervisorUnavailable.make({
        message: `usine can't verify the removal of earlier supervisor containers on ${remaining.join(" and ")}; refusing new turns`,
      });
    yield* removeFuseStorage(options.root).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not look for supervisor storage from an earlier version", {
          root: options.root,
          message: error.message,
        }),
      ),
    );
    return commands;
  });

  const check = Effect.fn("SupervisorSandbox.startupCheck")(function* () {
    yield* progress("looking for a container runtime");
    const commands = yield* findRuntime();
    yield* progress("preparing the supervisor image");
    yield* prepareImage(
      spawner,
      commands.runtime.runtime,
      options.image,
      Option.fromUndefinedOr(options.imagePullTimeout),
    );
    yield* progress("checking a test container");
    yield* checkContainer(commands);
    yield* Effect.logInfo("The supervisor's startup check passed", {
      runtime: commands.runtime.runtime,
    });
    return commands;
  });

  /** Refuses turns because of a failed check, and returns when the next check is due. */
  const awaitRetry = Effect.fn("SupervisorSandbox.awaitRetry")(function* ({
    message,
  }: SupervisorUnavailable) {
    yield* Effect.logWarning("The supervisor's startup check failed; retrying in one minute", {
      message,
    });
    const retry = yield* Deferred.make<void>();
    yield* SubscriptionRef.set(readiness, {
      _tag: "Failed",
      reason: SupervisorUnavailable.make({
        message: `${message.replace(/\.$/u, "")}. usine retries every minute.`,
      }),
      retry,
    });
    yield* Deferred.await(retry).pipe(Effect.timeoutOption(RETRY_INTERVAL));
  });

  const paused = Effect.gen(function* () {
    yield* Effect.logInfo(
      "Skipping supervisor image preparation because no supervisor is configured",
    );
    yield* prepare("waiting for a supervisor configuration");
    yield* findRuntime().pipe(
      Effect.catch(({ message }) =>
        Effect.logInfo(
          "Could not look for containers of an earlier process; no supervisor is configured",
          { message },
        ),
      ),
    );
  });

  yield* options.configured.pipe(
    Stream.changes,
    Stream.switchMap((configured) =>
      configured
        ? Stream.fromEffect(
            check().pipe(Effect.tapError(awaitRetry), Effect.retry(Schedule.forever)),
          )
        : Stream.fromEffectDrain(paused),
    ),
    Stream.runHead,
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (commands) => {
          uncleared.set(commands.runtime.runtime, commands);
          return SubscriptionRef.set(readiness, { _tag: "Ready", commands });
        },
      }),
    ),
    Effect.forkScoped,
  );

  /** Waits for a check to pass or to fail, other than with the failure `seen`. */
  const checkEnds = (seen?: Readiness) =>
    SubscriptionRef.changes(readiness).pipe(
      Stream.filter(
        (state) => state._tag === "Ready" || (state._tag === "Failed" && state !== seen),
      ),
      Stream.runHead,
    );
  const unavailable = Effect.map(SubscriptionRef.get(readiness), unavailableWhile);

  /**
   * Returns the runtime's commands for a turn once the startup check passes. After a failed
   * check, starts the next one now. Fails with why turns can't run when the check fails, or
   * doesn't end within 30 seconds.
   */
  const ready = Effect.gen(function* () {
    const seen = yield* SubscriptionRef.get(readiness);
    if (seen._tag === "Failed") {
      yield* Effect.logInfo("A supervisor turn waits for a new startup check after a failure", {
        reason: seen.reason.message,
      });
      // Does nothing while the scheduled check already runs, which this turn then waits for.
      yield* Deferred.succeed(seen.retry, undefined);
    }
    const ended = yield* checkEnds(seen).pipe(Effect.timeoutOption(READY_TIMEOUT));
    const current = yield* SubscriptionRef.get(readiness);
    if (Option.isNone(ended))
      yield* Effect.logWarning("Stopped waiting for the supervisor's startup check to end", {
        timeout: READY_TIMEOUT,
        reason: unavailableWhile(current).pipe(messageOf, Option.getOrNull),
      });
    switch (current._tag) {
      case "Ready":
        return current.commands;
      case "Preparing":
        return yield* notReady(current.step);
      case "Failed":
        return yield* current.reason;
    }
  }).pipe(Effect.withSpan("SupervisorSandbox.ready"));

  return {
    ready,
    unavailable,
    /** `unavailable` now, and then each value with another reason. */
    changes: SubscriptionRef.changes(readiness).pipe(
      Stream.map(unavailableWhile),
      Stream.changesWith((before, after) => Equal.equals(messageOf(before), messageOf(after))),
    ),
    /** `unavailable`, once the first startup check ended. */
    checked: Effect.andThen(checkEnds(), unavailable),
    /** `unavailable`, after a new startup check when the last one failed. */
    recheck: Effect.gen(function* () {
      const { _tag } = yield* SubscriptionRef.get(readiness);
      if (_tag === "Failed")
        yield* ready.pipe(
          Effect.asVoid,
          Effect.catchTag("SupervisorUnavailable", ({ message }) =>
            Effect.logInfo("The supervisor is still unavailable after a recheck", {
              reason: message,
            }),
          ),
        );
      return yield* unavailable;
    }).pipe(Effect.withSpan("SupervisorSandbox.recheck")),
  };
});
