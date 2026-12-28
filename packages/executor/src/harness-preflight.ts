import type { ChildHost } from "@usine/agents/child-host";
import { catalog, type CredentialRoute, type Placement } from "@usine/agents/harness";
import { Harnesses, hostPlacement, type ModelHost, ProbeTarget } from "@usine/agents/harness/node";
import { preflight } from "@usine/agents/preflight";
import type { BrainSpec } from "@usine/core/agent/brain";
import {
  type HarnessModels,
  type HarnessReadiness,
  HarnessUnavailableError,
} from "@usine/core/agent/capability";
import type { ModelProviderId } from "@usine/core/agent/provider";
import type { ContainerImage, MachineId, WorkerName } from "@usine/core/worker";
import { Array as Arr, Effect, Option, Ref, Schema } from "effect";
import {
  type ExecutorError,
  ExecutorOperationError,
  HarnessProgress,
  logPreflightFailure,
  WorkerCapabilityError,
} from "./executor.ts";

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

/** Returns `error` of a preflight with `progress`, what its harness checks finished before it. */
const withProgress = (
  error: ExecutorOperationError | WorkerCapabilityError,
  progress: Option.Option<HarnessProgress>,
) =>
  error._tag === "WorkerCapabilityError"
    ? WorkerCapabilityError.make({
        worker: error.worker,
        capability: error.capability,
        refusedImage: error.refusedImage,
        message: error.message,
        progress,
        cause: error.cause,
      })
    : ExecutorOperationError.make({
        operation: error.operation,
        message: error.message,
        progress,
        cause: error.cause,
      });

const lacksProgress = (
  error: ExecutorError,
): error is ExecutorOperationError | WorkerCapabilityError =>
  error._tag !== "CredentialUnavailableError" && Option.isNone(error.progress);

/** What the harness checks of a running preflight finished; `None` before the first one. */
export type FinishedChecks = Ref.Ref<Option.Option<HarnessProgress>>;

/**
 * Runs the checks of a Worker's preflight, which record in `finished` each harness check that they
 * finish. An error of a later check, or of a deadline that stopped the harness checks, gets that
 * record as its `progress`.
 */
export const keepingProgress = Effect.fnUntraced(function* <A, R>(
  checks: (finished: FinishedChecks) => Effect.Effect<A, ExecutorError, R>,
) {
  const finished = yield* Ref.make(Option.none<HarnessProgress>());
  return yield* checks(finished).pipe(
    Effect.catchIf(lacksProgress, (error) =>
      Ref.get(finished).pipe(
        Effect.flatMap((progress) => Effect.fail(withProgress(error, progress))),
      ),
    ),
  );
});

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
 * `decisions`, the brains of the Agents' decision sessions. The check records in `finished` what it
 * finished, for a preflight that `keepingProgress` runs.
 */
export type ModelListing =
  | "skip"
  | { readonly decisions: ReadonlyArray<BrainSpec>; readonly finished?: FinishedChecks };

/**
 * Probes each distinct brain on `worker`, or on its provisioned `machine` if `Some`, and fails with
 * a capability error if a harness is unavailable. Each runtime owns its login synchronization.
 *
 * Unless `listing` is `skip`, returns the models that each harness offers, one list per harness and
 * provider, and none for a harness that listed none. A failure then has in `progress` the brains
 * that passed before it and their lists, whether the harness is unavailable or its probe failed,
 * such as at the Gateway. A model that a harness doesn't list passes, because the operator's view of the agent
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
  const passed: Array<BrainSpec> = [];
  const askedDecisions: Array<BrainSpec> = [];
  /** Returns what the check finished until now, or before `failed`. */
  const progress = (failed: Option.Option<BrainSpec>) =>
    HarnessProgress.make({
      passed: [...passed],
      decisions: [...askedDecisions],
      failed,
      models: latestModels(lists),
    });
  /** Returns what the check finished before `failed`, or `None` if it lists no models. */
  const progressBefore = (failed: BrainSpec) =>
    listing === "skip" ? Option.none() : Option.some(failed).pipe(progress, Option.some);
  /** Records what the check finished until now, if the caller keeps it. */
  const recordFinished = Effect.suspend(() =>
    listing === "skip" || listing.finished === undefined
      ? Effect.void
      : Ref.set(listing.finished, Option.none().pipe(progress, Option.some)),
  );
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
    }).pipe(Effect.mapError((error) => withProgress(error, progressBefore(brain))));
    if (result._tag === "HarnessUnavailableError")
      return yield* WorkerCapabilityError.make({
        worker,
        capability: result.capability === "login" ? "harness-login" : "toolchain",
        message: result.message,
        progress: progressBefore(brain),
        cause: result,
      });
    passed.push(brain);
    lists.push(...Option.toArray(result.models));
    yield* recordFinished;
    yield* Effect.logInfo("Worker harness preflight verified", {
      worker,
      harness: brain.harness,
      model: brain.model,
    });
  }
  const decisions = listing === "skip" ? [] : listing.decisions;
  if (distinct.length === 0)
    yield* Effect.logInfo("The preflight checks no harness", {
      ...fields,
      decisions: decisions.length,
      reason: "The roster has no brain that must run",
    });
  for (const brain of decisions) {
    const provider = listedProvider(brain);
    if (Option.isNone(provider) || !firstToAsk(brain)) {
      yield* Effect.logInfo("The preflight doesn't ask for the models of a decision brain", {
        ...fields,
        harness: brain.harness,
        model: brain.model,
        ...Option.match(provider, {
          onNone: () => ({ reason: "The harness knows no provider for the model" }),
          onSome: (id) => ({
            provider: id,
            reason: "An earlier brain of the preflight has the same harness and provider",
          }),
        }),
      });
      continue;
    }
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
    askedDecisions.push(brain);
    yield* recordFinished;
  }
  return latestModels(lists);
}, logPreflightFailure);

const isHarnessUnavailable = Schema.is(HarnessUnavailableError);

/** Returns whether `error` reports a harness that is missing, doesn't run, or isn't supported. */
const lacksHarness = (error: ExecutorError): error is WorkerCapabilityError =>
  error._tag === "WorkerCapabilityError" &&
  isHarnessUnavailable(error.cause) &&
  (error.cause.capability === "binary" || error.cause.capability === "version");

/**
 * Returns `check`, the readiness check of `brain` in a container from `image`, which refuses the
 * image if the harness is missing, doesn't run, or isn't supported there: the image has the
 * harness, so every container from it fails the same way. Other failures, such as a login, stay.
 */
export const refusingImage = <A, R>(
  check: Effect.Effect<A, ExecutorError, R>,
  image: ContainerImage,
  brain: BrainSpec,
): Effect.Effect<A, ExecutorError, R> =>
  Effect.catchIf(check, lacksHarness, (error) =>
    Effect.logWarning("The attempt image can't run the attempt's harness; the worker refuses it", {
      worker: error.worker,
      image,
      harness: brain.harness,
      message: error.message,
    }).pipe(
      Effect.andThen(
        Effect.fail(
          WorkerCapabilityError.make({
            worker: error.worker,
            capability: "container",
            refusedImage: Option.some(image),
            message: `The attempt image ${image} can't run ${brain.harness}: ${error.message}`,
            // The check covers no other brain, so the harnesses before this one keep their record.
            progress: Option.some(
              HarnessProgress.make({
                passed: [],
                decisions: [],
                failed: Option.some(brain),
                models: [],
              }),
            ),
            cause: error.cause,
          }),
        ),
      ),
    ),
  );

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
