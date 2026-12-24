import type { ChildHost } from "@usine/agents/child-host";
import { catalog, type CredentialRoute, type Placement } from "@usine/agents/harness";
import { Harnesses, hostPlacement, type ModelHost, ProbeTarget } from "@usine/agents/harness/node";
import { preflight } from "@usine/agents/preflight";
import type { BrainSpec } from "@usine/core/agent/brain";
import type { HarnessModels, HarnessReadiness } from "@usine/core/agent/capability";
import type { ModelProviderId } from "@usine/core/agent/provider";
import type { MachineId, WorkerName } from "@usine/core/worker";
import { Array as Arr, Effect, Option } from "effect";
import { logPreflightFailure, ExecutorOperationError, WorkerCapabilityError } from "./executor.ts";

/** Whose login a probe checks, and what it does with the harness's model list. */
export type ProbeRequest = Pick<ProbeTarget, "worker" | "machine" | "modelPolicy">;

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

/** Returns the ID of the provider whose models a harness lists for `brain`, if it lists any. */
const listedProvider = (brain: BrainSpec): Option.Option<ModelProviderId> =>
  Option.map(catalog.modelProvider(brain), ({ id }) => id);

/**
 * Which model lists a readiness check returns: `skip`, for an Attempt's preparation, or, for a
 * Worker's preflight, the lists of the checked brains' providers and of the providers of
 * `decisions`, the brains of the Agents' decision sessions.
 */
export type ModelListing = "skip" | { readonly decisions: ReadonlyArray<BrainSpec> };

/**
 * Probes each distinct brain on `worker`, or on its provisioned `machine` if `Some`, and fails with
 * a capability error if a harness is unavailable. Each runtime owns its login synchronization.
 *
 * Unless `listing` is `skip`, returns the models that each harness offers, one list per harness and
 * provider, and none for a harness that listed none. A capability error then has the lists read
 * before it. A model that a harness doesn't list passes, because the operator's view of the agent
 * warns about it. A harness is asked once per provider, for the first brain that needs its list. A
 * decision brain is asked only for the list of a provider that no checked brain uses, and its
 * failure is logged.
 */
export const verifyHarnessReadiness = Effect.fn("Executor.verifyHarnessReadiness")(function* (
  worker: WorkerName,
  machine: Option.Option<MachineId>,
  brains: ReadonlyArray<BrainSpec>,
  probe: HarnessProbe,
  listing: ModelListing = "skip",
) {
  const fields = {
    worker,
    ...Option.match(machine, { onNone: () => ({}), onSome: (id) => ({ machine: id }) }),
  };
  yield* Effect.annotateCurrentSpan({ ...fields, listsModels: listing !== "skip" });
  const distinct = Arr.dedupe(brains);
  const asked = new Set<string>();
  /** Returns whether `brain` is the first to need the list of its harness and provider. */
  const firstToAsk = (brain: BrainSpec) => {
    const key = `${brain.harness} ${Option.getOrElse(listedProvider(brain), () => "")}`;
    if (asked.has(key)) return false;
    asked.add(key);
    return true;
  };
  const lists: Array<HarnessModels> = [];
  for (const brain of distinct) {
    const asks = listing !== "skip" && firstToAsk(brain);
    if (listing !== "skip" && !asks)
      yield* Effect.logInfo("The preflight doesn't ask the harness for its models again", {
        ...fields,
        harness: brain.harness,
        model: brain.model,
        reason: "An earlier brain of the preflight has the same harness and provider",
      });
    const result = yield* probe(brain, {
      worker,
      machine,
      modelPolicy: listing === "skip" ? "refuse-unlisted" : asks ? "report" : "allow-unlisted",
    });
    if (result._tag === "HarnessUnavailableError")
      return yield* WorkerCapabilityError.make({
        worker,
        capability: result.capability === "login" ? "harness-login" : "toolchain",
        models: listing === "skip" ? Option.none() : Option.some(latestModels(lists)),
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
  const decisions = listing === "skip" ? [] : listing.decisions;
  for (const brain of decisions) {
    if (Option.isNone(listedProvider(brain)) || !firstToAsk(brain)) continue;
    const unread = (message: string) =>
      Effect.logInfo("The preflight read no models for a decision brain, which it never refuses", {
        ...fields,
        harness: brain.harness,
        model: brain.model,
        reason: message,
      });
    yield* probe(brain, { worker, machine, modelPolicy: "report-only" }).pipe(
      Effect.flatMap((result) =>
        result._tag === "HarnessUnavailableError"
          ? unread(result.message)
          : Effect.sync(() => lists.push(...Option.toArray(result.models))),
      ),
      Effect.catch((error) => unread(error.message)),
    );
  }
  return latestModels(lists);
}, logPreflightFailure);

/** How `agentsHarnessProbe` checks a brain. */
export interface AgentsProbeOptions {
  /** The route that supplies the model credential; defaults to the harness's login on the host. */
  readonly credential?: CredentialRoute;
  /** Defaults to the host's kind; a sandbox shell passes `sandbox`. */
  readonly placement?: Placement;
  /**
   * Acquires the host with the credential of the Attempt's sessions, for a harness to list the
   * models of a brain, as in `ProbeTarget`. Defaults to the probe's host.
   */
  readonly modelHost?: (brain: BrainSpec) => ModelHost;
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
  (brain, { worker, machine, modelPolicy }) =>
    preflight(
      brain,
      ProbeTarget.make({
        host,
        environment,
        placement,
        credential,
        worker,
        machine,
        modelHost: modelHost(brain),
        modelPolicy,
      }),
    ).pipe(
      Effect.mapError((cause) =>
        ExecutorOperationError.make({
          operation: "preflight",
          message: cause.message,
          cause,
        }),
      ),
      Effect.provideService(Harnesses, harnesses),
    );
