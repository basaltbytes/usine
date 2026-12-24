import type { ChildHost } from "@usine/agents/child-host";
import type { CredentialRoute, Placement } from "@usine/agents/harness";
import { Harnesses, hostPlacement, ProbeTarget } from "@usine/agents/harness/node";
import { preflight } from "@usine/agents/preflight";
import type { BrainSpec, Harness } from "@usine/core/agent/brain";
import type { HarnessModels, HarnessReadiness } from "@usine/core/agent/capability";
import type { MachineId, WorkerName } from "@usine/core/worker";
import { Array as Arr, Effect, Option, type Scope } from "effect";
import { logPreflightFailure, ExecutorOperationError, WorkerCapabilityError } from "./executor.ts";

/** Whose login a probe checks, and what it does about the harness's model list. */
export interface ProbeRequest extends Pick<ProbeTarget, "worker" | "machine"> {
  /** Whether the probe reads the models that the harness offers. */
  readonly readModels: boolean;
  /** As in `ProbeTarget`: whether a model that the harness doesn't list fails the probe. */
  readonly unlistedModel: ProbeTarget["unlistedModel"];
}

/**
 * A function that reports one brain's readiness on a Worker. Only a readiness report indicates a
 * capability gap; transport failures and timeouts are retryable `ExecutorOperationError`s.
 */
export type HarnessProbe = (
  brain: BrainSpec,
  login: ProbeRequest,
) => Effect.Effect<HarnessReadiness, ExecutorOperationError | WorkerCapabilityError>;

/** Returns the last list that `lists` has for each harness and provider. */
const latestModels = (lists: ReadonlyArray<HarnessModels>): ReadonlyArray<HarnessModels> => [
  ...new Map(lists.map((list) => [`${list.harness} ${list.provider}`, list] as const)).values(),
];

/**
 * Probes each distinct brain on `worker`, or on its provisioned `machine` if `Some`, and fails with
 * a capability error if a harness is unavailable. Each runtime owns its login synchronization.
 *
 * With `models` `read`, as a Worker's preflight runs it, returns the models that each harness
 * offers, one list per harness and provider, and none for a harness that listed none. A model that a
 * harness doesn't list then passes, because the operator's view of the agent warns about it. A
 * harness that lists its models apart from its checks is asked once, for its first brain. With
 * `skip`, as an Attempt's preparation runs it, asks for no list.
 */
export const verifyHarnessReadiness = Effect.fn("Executor.verifyHarnessReadiness")(function* (
  worker: WorkerName,
  machine: Option.Option<MachineId>,
  brains: ReadonlyArray<BrainSpec>,
  probe: HarnessProbe,
  models: "read" | "skip" = "skip",
) {
  const fields = {
    worker,
    ...Option.match(machine, { onNone: () => ({}), onSome: (id) => ({ machine: id }) }),
  };
  yield* Effect.annotateCurrentSpan({ ...fields, models });
  const distinct = Arr.dedupe(brains);
  const asked = new Set<Harness>();
  const lists: Array<HarnessModels> = [];
  for (const brain of distinct) {
    const result = yield* probe(brain, {
      worker,
      machine,
      readModels: models === "read" && !asked.has(brain.harness),
      unlistedModel: models === "read" ? "allow" : "refuse",
    });
    asked.add(brain.harness);
    if (result._tag === "HarnessUnavailableError")
      return yield* WorkerCapabilityError.make({
        worker,
        capability: result.capability === "login" ? "harness-login" : "toolchain",
        message: result.message,
        cause: result,
      });
    lists.push(...Option.toArray(result.models));
    yield* Effect.logInfo("Worker harness preflight verified", {
      worker,
      harness: brain.harness,
      model: brain.model,
    });
  }
  if (distinct.length === 0)
    yield* Effect.logDebug("No rostered harnesses to preflight", { worker });
  return latestModels(lists);
}, logPreflightFailure);

/** How `agentsHarnessProbe` checks a brain. */
export interface AgentsProbeOptions {
  /** The route that supplies the model credential; defaults to the harness's login on the host. */
  readonly credential?: CredentialRoute;
  /** Defaults to the host's kind; a sandbox shell passes `sandbox`. */
  readonly placement?: Placement;
  /**
   * Returns the host with the credential of the Attempt's sessions, until the scope closes, for a
   * harness to list the models of a brain; `None` reads no list. Defaults to the probe's host.
   */
  readonly modelHost?: (
    brain: BrainSpec,
  ) => Effect.Effect<Option.Option<ChildHost>, never, Scope.Scope>;
}

/**
 * Returns a probe that checks one brain where `host` runs children, with `environment` as the
 * child's environment. A timeout or unreachable host is a retryable infrastructure error.
 */
export const agentsHarnessProbe =
  (
    harnesses: Harnesses["Service"],
    host: ChildHost,
    environment: Readonly<Record<string, string>>,
    {
      credential = "host-login",
      placement = hostPlacement(host),
      modelHost = () => Effect.succeedSome(host),
    }: AgentsProbeOptions = {},
  ): HarnessProbe =>
  (brain, { worker, machine, readModels, unlistedModel }) =>
    (readModels ? modelHost(brain) : Effect.succeedNone).pipe(
      Effect.flatMap((modelHost) =>
        preflight(
          brain,
          ProbeTarget.make({
            host,
            environment,
            placement,
            credential,
            worker,
            machine,
            modelHost,
            unlistedModel,
          }),
        ),
      ),
      Effect.scoped,
      Effect.mapError((cause) =>
        ExecutorOperationError.make({
          operation: "preflight",
          message: cause.message,
          cause,
        }),
      ),
      Effect.provideService(Harnesses, harnesses),
    );
