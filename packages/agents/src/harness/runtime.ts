import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import {
  HarnessModels,
  HarnessReadiness,
  HarnessReady,
  HarnessUnavailableError,
} from "@usine/core/agent/capability";
import type { ModelProvider } from "@usine/core/agent/provider";
import type { Scope } from "effect";
import type { AgentSessionError } from "../runtime.ts";
import { MachineId, WorkerName } from "@usine/core/worker";
import { type Brand, Effect, Option, Schema } from "effect";
import { admitBrain, AdmissionContext } from "./admission.ts";
import { codingAgent } from "./launch.ts";
import type { HarnessCatalog } from "./harness.ts";
import { CredentialRoute, Placement } from "./capability.ts";
import { ChildHost } from "../child-host/child-host.ts";
import { SessionOperationError } from "../runtime.ts";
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
   * The host through which the probe also reads the models that the harness offers: `host`, with
   * the credential of the attempt's sessions if they don't use the host's login. `None` reads none.
   */
  modelHost: Schema.Option(ChildHost).pipe(Schema.withConstructorDefault(Effect.succeedNone)),
  /** Whether a model that the harness doesn't list fails a check that reads the list anyway. */
  unlistedModel: Schema.Literals(["refuse", "allow"]).pipe(
    Schema.withConstructorDefault(Effect.succeed("refuse" as const)),
  ),
}) {}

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
  /** Stops a retained native process of `spec` without reopening its conversation. */
  readonly stop: (spec: SessionSpec) => Effect.Effect<void, AgentSessionError>;
  readonly preflight: (
    brain: BrainSpec,
    target: ProbeTarget,
  ) => Effect.Effect<HarnessReadiness, SessionOperationError>;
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

/** Checks a worker's coding-agent brain against the dispatched runtime's catalog. */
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
      codingAgent,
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
        capability: "binary",
        message: error.message,
      }),
    ),
  );
});

/** The time a harness has to list its models, after its preflight checks passed. */
const MODELS_TIMEOUT = "30 seconds";

/**
 * Returns the models that `read` lists. A list that is empty, fails, or takes longer than
 * `MODELS_TIMEOUT` is `None`, which the log explains: an unread list is no capability gap.
 */
const listedModels = <R>(
  brain: BrainSpec,
  target: ProbeTarget,
  read: Effect.Effect<HarnessModels, SessionOperationError, R>,
) => {
  const fields = {
    harness: brain.harness,
    worker: target.worker,
    credential: target.credential,
  };
  const unread = (reason: string) =>
    Effect.logInfo("Preflight read no model list from the harness", { ...fields, reason }).pipe(
      Effect.as(Option.none<HarnessModels>()),
    );
  return read.pipe(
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
      SessionOperationError: ({ message }) => unread(message),
    }),
  );
};

/**
 * Applies the shared preflight deadline and reports capability gaps without retrying them.
 * `check` returns the models that it had to list for its checks, or `None`. For a target with a
 * `modelHost`, `readModels` then lists them through that host if `check` didn't.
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
  readModels: Option.Option<
    (
      brain: BrainSpec,
      target: ProbeTarget,
      host: ChildHost,
    ) => Effect.Effect<HarnessModels, SessionOperationError, R2>
  > = Option.none(),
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
        readModels: Option.isSome(target.modelHost),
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
        Option.isNone(checked) && Option.isSome(readModels) && Option.isSome(target.modelHost)
          ? yield* listedModels(
              brain,
              target,
              readModels.value(brain, target, target.modelHost.value),
            )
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
