import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import {
  HarnessModels,
  HarnessReadiness,
  HarnessReady,
  HarnessUnavailableError,
} from "@usine/core/agent/capability";
import type { ModelProvider } from "@usine/core/agent/provider";
import type { HarnessReport } from "@usine/core/computer";
import type { AgentSessionError } from "../runtime.ts";
import { MachineId, WorkerName } from "@usine/core/worker";
import { type Brand, Effect, type FileSystem, Option, Schema, type Scope } from "effect";
import { admitBrain, AdmissionContext } from "./admission.ts";
import { codingAgent } from "./launch.ts";
import type { HarnessCatalog } from "./harness.ts";
import { supervisor } from "./supervisor/role.ts";
import { CredentialRoute, Placement } from "./capability.ts";
import { ChildHost } from "../child-host/child-host.ts";
import { type SessionOperation, SessionOperationError } from "../runtime.ts";
import type { ContinuationPolicy } from "./continuation.ts";
import type {
  Completion,
  CompletionError,
  CompletionOutput,
  NativeSession,
  SessionSpec,
  Start,
} from "./contract.ts";
import { type HostToolServices, type HostToolSet, hostToolSet, noHostTools } from "./tools.ts";
import type { Tool, Toolkit } from "effect/ai";

/**
 * What a probe does with the models that the harness lists.
 *
 * - `refuse-unlisted`, for an Attempt's preparation: reads no list apart from the checks, and fails
 *   if the checks read one without the brain's model.
 * - `report`, for a Worker's preflight: returns the list. A model outside a list that has other
 *   models of its provider passes.
 * - `allow-unlisted`: as `report`, but reads no list apart from the checks.
 * - `report-only`: returns the list without checking the brain's model and effort.
 */
export const ModelPolicy = Schema.Literals([
  "refuse-unlisted",
  "report",
  "allow-unlisted",
  "report-only",
]);
export type ModelPolicy = typeof ModelPolicy.Type;

/** Returns the host that a harness lists its models through until the scope closes, or `None`. */
export type ModelHost = Effect.Effect<Option.Option<ChildHost>, never, Scope.Scope>;

/** Where and how to check a brain without starting a prompt. */
export class ProbeTarget extends Schema.Class<
  ProbeTarget,
  Brand.Brand<"@usine/agents/harness/runtime/ProbeTarget">
>("@usine/agents/ProbeTarget")({
  host: ChildHost,
  environment: Schema.Record(Schema.String, Schema.String),
  /** Where `host` runs sessions; a sandbox shell is `sandbox`, not `ssh`. */
  placement: Placement,
  /** The route that supplies the model credential, as admission names it. */
  credential: CredentialRoute,
  worker: WorkerName,
  machine: Schema.Option(MachineId),
  /**
   * Acquires the host through which Claude Code or Codex lists its models: `host`, with the
   * credential of the attempt's sessions if they don't use the host's login. Runs only after the
   * checks pass, and only for a `modelPolicy` that reads the list. Without it, neither lists any.
   */
  modelHost: Schema.declare((value): value is ModelHost => Effect.isEffect(value), {
    expected: "an effect that acquires a ChildHost",
  }).pipe(Schema.withConstructorDefault(Effect.succeed<ModelHost>(Effect.succeedNone))),
  modelPolicy: ModelPolicy.pipe(
    Schema.withConstructorDefault(Effect.succeed("refuse-unlisted" as const)),
  ),
}) {}

/** What usine gives a harness on a member's computer. */
export interface ComputerDirectory {
  /** A folder that only usine's sessions of the harness use. It lasts between turns. */
  readonly directory: string;
  /** The environment of the member's own harness, without model credentials. */
  readonly environment: Readonly<Record<string, string>>;
}

/**
 * One harness behind a role-neutral seam: a preflight without a prompt, native sessions opened
 * from a `SessionSpec`, and structured completions. Roles add their policy on top, as
 * `childContinuation` does for children.
 */
export interface HarnessRuntime {
  readonly id: Harness;
  /**
   * Opens the native session that `spec` describes in the calling scope, starting with a prompt
   * or reopening a saved conversation. `continuation` supplies the restored conversation state and
   * the recovery decisions after a lost transport. The session can call the tools of `tools`, with
   * the handlers of the calling context, so the role that opens it scopes what they reach; when
   * the role closes native tools, they are the only tools that the session lists.
   */
  readonly open: <Tools extends Record<string, Tool.Any> = Record<never, never>>(
    spec: SessionSpec,
    start: Start,
    continuation: ContinuationPolicy,
    tools?: Toolkit.Toolkit<Tools> | HostToolSet,
  ) => Effect.Effect<NativeSession, AgentSessionError, Scope.Scope | HostToolServices<Tools>>;
  /**
   * Sends `prompt` once and returns one value that `output` decodes, without saving a
   * conversation. The harness offers the model no usine tools, and a harness that can't turn its
   * own tools off runs them without write access.
   */
  readonly complete: <A>(
    spec: SessionSpec,
    prompt: string,
    output: CompletionOutput<A>,
  ) => Effect.Effect<Completion<A>, CompletionError>;
  /**
   * Whether `error`, which reopening a saved conversation failed with, says that the harness no
   * longer has it, such as after it removed old ones. Absent for a harness that doesn't say so.
   */
  readonly lacksConversation?: ((error: AgentSessionError) => boolean) | undefined;
  /** Stops a retained native process of `spec` without reopening its conversation. */
  readonly stop: (spec: SessionSpec) => Effect.Effect<void, AgentSessionError>;
  readonly preflight: (
    brain: BrainSpec,
    target: ProbeTarget,
  ) => Effect.Effect<HarnessReadiness, SessionOperationError>;
  /**
   * Returns the environment of every process of the harness on a member's computer. It keeps the
   * member's sign-in, and leaves out what else they configured for the harness, which could act
   * outside the limits of a turn. Absent for a harness whose launch options alone leave that out.
   */
  readonly computerEnvironment?:
    | ((
        computer: ComputerDirectory,
      ) => Effect.Effect<
        Readonly<Record<string, string>>,
        HarnessUnavailableError,
        FileSystem.FileSystem
      >)
    | undefined;
  /**
   * Reports the harness of a member's computer without a model call or a sign-in. Absent for a
   * harness that doesn't run there.
   */
  readonly inspect?: ((target: ProbeTarget) => Effect.Effect<HarnessReport>) | undefined;
}

/** Opens a native session that serves `tools`, already bound to the opening role's handlers. */
export type OpenSession = (
  spec: SessionSpec,
  start: Start,
  continuation: ContinuationPolicy,
  tools: HostToolSet,
) => Effect.Effect<NativeSession, AgentSessionError, Scope.Scope>;

/** Returns `HarnessRuntime.open` over an adapter's `open`, binding the toolkit to its handlers. */
export const openWithTools =
  (open: OpenSession): HarnessRuntime["open"] =>
  (spec, start, continuation, tools) =>
    tools === undefined
      ? open(spec, start, continuation, noHostTools)
      : !Effect.isEffect(tools)
        ? open(spec, start, continuation, tools)
        : Effect.flatMap(hostToolSet(tools), (bound) => open(spec, start, continuation, bound));

export const loginUnavailable = (brain: BrainSpec, message: string) =>
  HarnessUnavailableError.make({ harness: brain.harness, capability: "login", message });

/**
 * Returns the models of `provider` that the harness of `brain` listed under `names`, each once.
 * Leaves out a name that no agent can set, such as a blank one.
 */
export const harnessModels = (
  brain: BrainSpec,
  provider: ModelProvider,
  names: ReadonlyArray<string>,
): HarnessModels =>
  HarnessModels.make({
    harness: brain.harness,
    provider: provider.id,
    models: [...new Set(names)].flatMap((name) =>
      Option.toArray(Schema.decodeOption(ModelId)(name)),
    ),
  });

/**
 * Checks a worker's coding-agent brain, or the supervisor brain of a member's computer, against
 * the dispatched runtime's catalog.
 */
export const admitPreflight = Effect.fn("HarnessAdmission.preflight")(function* (
  catalog: HarnessCatalog,
  brain: BrainSpec,
  target: ProbeTarget,
) {
  yield* Effect.annotateCurrentSpan({
    harness: brain.harness,
    model: brain.model,
    worker: target.worker,
  });
  return yield* Effect.fromResult(
    admitBrain(
      catalog,
      target.placement === "computer" ? supervisor : codingAgent,
      brain,
      AdmissionContext.make({ placement: target.placement, credential: target.credential }),
    ),
  ).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Worker brain refused", {
        role: error.role,
        harness: error.harness,
        missing: error.missing,
        worker: target.worker,
      }),
    ),
    Effect.mapError((error) =>
      HarnessUnavailableError.make({
        harness: error.harness,
        capability: "admission",
        message: error.message,
      }),
    ),
  );
});

/** The time a harness has to list its models, after its preflight checks passed. */
const MODELS_TIMEOUT = "30 seconds";

/**
 * Lists the models that a harness offers through `host`. Its errors must have no text that the
 * harness sent, which can repeat a credential. Fails with `HarnessUnavailableError` if the harness
 * reports that its credential was refused.
 */
type ReadModels<R> = (
  brain: BrainSpec,
  target: ProbeTarget,
  host: ChildHost,
) => Effect.Effect<HarnessModels, HarnessUnavailableError | SessionOperationError, R>;

/**
 * Returns the models that `readModels` lists through the target's model host. A list that is empty,
 * fails, or takes longer than `MODELS_TIMEOUT` is `None`, which the log explains: an unread list is
 * no capability gap, unless the credential was refused.
 */
const listedModels = <R>(brain: BrainSpec, target: ProbeTarget, readModels: ReadModels<R>) => {
  const fields = {
    harness: brain.harness,
    worker: target.worker,
    credential: target.credential,
  };
  const unread = (reason: string, operation: SessionOperation = "launch") =>
    Effect.logInfo("Preflight read no model list from the harness", {
      ...fields,
      operation,
      reason,
    }).pipe(Effect.as(Option.none<HarnessModels>()));
  const read = (host: ChildHost) =>
    readModels(brain, target, host).pipe(
      Effect.timeout(MODELS_TIMEOUT),
      Effect.flatMap((listed) =>
        listed.models.length === 0
          ? unread(`${brain.harness} listed no models`)
          : Effect.logInfo("Read the models that the harness offers", {
              ...fields,
              provider: listed.provider,
              models: listed.models.length,
            }).pipe(Effect.as(Option.some(listed))),
      ),
      Effect.catchTags({
        TimeoutError: () => unread(`no answer within ${MODELS_TIMEOUT}`),
        SessionOperationError: ({ message, operation }) => unread(message, operation),
      }),
    );
  return target.modelHost.pipe(
    Effect.flatMap(
      Option.match({ onNone: () => unread("the target has no host to list them"), onSome: read }),
    ),
    Effect.scoped,
  );
};

const readsList = (policy: ModelPolicy): boolean => policy === "report" || policy === "report-only";

/**
 * Applies the shared preflight deadline and reports capability gaps without retrying them.
 * `check` returns the models that it had to list for its checks, or `None`. If the target's
 * `modelPolicy` reads the list, `readModels` then lists them if `check` didn't.
 */
export const checkedPreflight = <R, R2 = never>(
  check: (
    brain: BrainSpec,
    target: ProbeTarget,
  ) => Effect.Effect<
    Option.Option<HarnessModels>,
    HarnessUnavailableError | SessionOperationError,
    R
  >,
  readModels: Option.Option<ReadModels<R2>> = Option.none(),
) =>
  Effect.fn("HarnessRuntime.preflight")(
    function* (brain: BrainSpec, target: ProbeTarget) {
      yield* Effect.annotateCurrentSpan({
        harness: brain.harness,
        model: brain.model,
        worker: target.worker,
        host: target.host._tag,
        placement: target.placement,
        credential: target.credential,
        modelPolicy: target.modelPolicy,
        ...Option.match(target.machine, { onNone: () => ({}), onSome: (machine) => ({ machine }) }),
      });
      const checked = yield* check(brain, target).pipe(
        Effect.timeout("60 seconds"),
        Effect.catchTag("TimeoutError", (cause) =>
          SessionOperationError.make({
            operation: "launch",
            sessionId: Option.none(),
            message: `${brain.harness} readiness check timed out`,
            cause,
          }),
        ),
      );
      yield* Effect.logInfo("Worker harness verified", {
        harness: brain.harness,
        model: brain.model,
        worker: target.worker,
        credential: target.credential,
      });
      const models =
        Option.isNone(checked) && Option.isSome(readModels) && readsList(target.modelPolicy)
          ? yield* listedModels(brain, target, readModels.value)
          : checked;
      return HarnessReady.make({ harness: brain.harness, models });
    },
    (effect, brain) =>
      effect.pipe(
        Effect.tapError((error) =>
          Effect.logError("Worker harness preflight failed", {
            harness: brain.harness,
            model: brain.model,
            errorTag: error._tag,
            message: error.message,
          }),
        ),
        Effect.catchTag("HarnessUnavailableError", (unavailable) => Effect.succeed(unavailable)),
      ),
  );
