import type { Harnesses, ModelHost } from "@usine/agents/harness/node";
import type { SandboxName } from "@usine/cloudflare";
import type { BrainSpec, Harness } from "@usine/core/agent/brain";
import { type DateTime, Effect, Option, Ref } from "effect";
import type { ExecutorOperationError } from "../executor.ts";
import { agentsHarnessProbe, type HarnessProbe, type ProbeRequest } from "../harness-preflight.ts";
import { redactedValues, sendingShell } from "../remote/commands.ts";
import { listingCredentials } from "./credentials.ts";
import type { CloudflareWorker } from "./workers.ts";

/**
 * Returns the probe of a brain in the sandbox `name`, whose checks get no credential. Without
 * `modelHost`, it lists no models.
 */
export const sandboxProbe = (
  harnesses: Harnesses["Service"],
  worker: CloudflareWorker,
  name: SandboxName,
  modelHost: (brain: BrainSpec) => ModelHost = () => Effect.succeedNone,
): HarnessProbe =>
  agentsHarnessProbe(
    harnesses,
    worker.shellFor(name),
    {},
    { credential: "api-key", placement: "sandbox", modelHost },
  );

/** What the probe of a preflight does with its sandbox. */
export interface PreflightSandbox {
  readonly harnesses: Harnesses["Service"];
  /** Returns the time to put on new sandbox credentials. */
  readonly issueTime: Effect.Effect<DateTime.Utc>;
  /** Returns the environment of an Attempt's sessions with the harness. */
  readonly environmentOf: (
    worker: CloudflareWorker,
    harness: Harness,
  ) => Readonly<Record<string, string>>;
  /** Revokes the sandbox's credentials, and returns whether the Worker confirmed it. */
  readonly revoke: (
    worker: CloudflareWorker,
    name: SandboxName,
    fields: Readonly<Record<string, string>>,
    remains: string,
  ) => Effect.Effect<boolean>;
  /** Destroys the sandbox, with every process in it. */
  readonly destroy: (
    worker: CloudflareWorker,
    name: SandboxName,
    reason: string,
  ) => Effect.Effect<void, ExecutorOperationError>;
  /** Creates the sandbox without credentials. */
  readonly create: (
    worker: CloudflareWorker,
    name: SandboxName,
  ) => Effect.Effect<void, ExecutorOperationError>;
}

/**
 * What earlier probes of a preflight left in its sandbox:
 *
 * - `unused`: nothing, because no probe ran in it.
 * - `probed`: processes of a probe that had no key, which can still run.
 * - `possibly-keyed`: a provider's key, from the grant until the Worker confirms the revocation.
 * - `revoked`: processes of a probe that had a key, which the Worker revoked.
 * - `absent`: no sandbox, because the preflight destroyed it and created no other.
 */
type SandboxUse = "unused" | "probed" | "possibly-keyed" | "revoked" | "absent";

/** Returns why a probe needs another sandbox than one in the state `use`, if it does. */
const replacementReason = (use: SandboxUse, listsModels: boolean): Option.Option<string> => {
  switch (use) {
    case "unused":
      return Option.none();
    case "probed":
      return listsModels
        ? Option.some("a harness gets a provider's key only in a sandbox that ran no other check")
        : Option.none();
    case "possibly-keyed":
    case "revoked":
      return Option.some("an earlier harness check had a provider's key in it");
    case "absent":
      return Option.some("an earlier attempt to replace it did not create another");
  }
};

/** The probe of a preflight's brains in its sandbox, and the check that ends the preflight. */
interface PreflightProbe {
  readonly probe: HarnessProbe;
  /**
   * Destroys the sandbox if it can still hold a provider's key, and fails if the Worker doesn't
   * confirm it. A preflight runs it after its last probe, before it passes.
   */
  readonly confirmNoKey: Effect.Effect<void, ExecutorOperationError>;
}

/**
 * Returns a function that gives the probe of a preflight's brains in its sandbox, in which only a
 * model list gets a credential. The end of a command's stream doesn't show that its processes
 * ended, and they could use the key of a later grant. So a probe that lists models starts in a
 * sandbox that ran no other probe, and no probe runs in a sandbox that had a key: the probe
 * replaces the sandbox first, and fails if it can't.
 */
export const preflightProbeFor = ({
  harnesses,
  issueTime,
  environmentOf,
  revoke,
  destroy,
  create,
}: PreflightSandbox) => {
  /**
   * Gives the sandbox `name` the key of the provider of `brain`'s model until the scope closes, and
   * returns its shell with the environment of the Attempt's sessions. The sandbox can't reach
   * GitHub or another provider. Returns `None`, with the reason logged, if the grant fails.
   */
  const acquireModelHost = Effect.fn("CloudflareExecutor.acquireModelHost")(function* (
    worker: CloudflareWorker,
    name: SandboxName,
    brain: BrainSpec,
    use: Ref.Ref<SandboxUse>,
  ) {
    const fields = { worker: worker.address.name, sandbox: name, harness: brain.harness };
    yield* Effect.annotateCurrentSpan(fields);
    const issuedAt = yield* issueTime;
    const credentials = listingCredentials(worker.address, brain, issuedAt);
    if (Option.isNone(credentials)) {
      yield* Effect.logInfo(
        "The Worker has no key for the provider of a harness's model list; the preflight reads none",
        { ...fields, model: brain.model },
      );
      return Option.none();
    }
    // Registered first, because a request that fails here can still reach the sandbox.
    yield* Effect.addFinalizer(() =>
      revoke(worker, name, fields, "the preflight destroys the sandbox before another check").pipe(
        Effect.flatMap((revoked) => (revoked ? Ref.set(use, "revoked") : Effect.void)),
      ),
    );
    yield* Ref.set(use, "possibly-keyed");
    const granted = yield* worker.client.credentials(name, credentials.value).pipe(
      Effect.tapError((error) =>
        Effect.logInfo(
          "Could not grant the credential for a harness's model list; the preflight reads none",
          { ...fields, message: error.message },
        ),
      ),
      Effect.option,
    );
    if (Option.isNone(granted)) return Option.none();
    yield* Effect.logInfo("Granted the sandbox the key of one provider for its model list", {
      ...fields,
      providers: credentials.value.providers.map(({ provider }) => provider).join(","),
    });
    return Option.some(
      sendingShell(worker.shellFor(name), redactedValues(environmentOf(worker, brain.harness))),
    );
  });

  return Effect.fnUntraced(function* (worker: CloudflareWorker, name: SandboxName) {
    const use = yield* Ref.make<SandboxUse>("unused");
    const probeInSandbox = sandboxProbe(harnesses, worker, name, (brain) =>
      acquireModelHost(worker, name, brain, use),
    );
    /** Replaces the sandbox if a probe with `modelPolicy` can't run in it. */
    const isolate = Effect.fn("CloudflareExecutor.isolatePreflightProbe")(function* ({
      modelPolicy,
    }: ProbeRequest) {
      yield* Effect.annotateCurrentSpan({ worker: worker.address.name, sandbox: name });
      const listsModels = modelPolicy === "report" || modelPolicy === "report-only";
      const current = yield* Ref.get(use);
      const reason = replacementReason(current, listsModels);
      if (Option.isNone(reason)) return;
      yield* destroy(worker, name, reason.value);
      // If the creation fails, the next probe has no sandbox to run in and creates one first.
      // Otherwise, the probe that runs next sets the state.
      yield* Ref.set(use, "absent");
      yield* create(worker, name);
    });
    const probe: HarnessProbe = (brain, request) =>
      isolate(request).pipe(
        Effect.andThen(Ref.set(use, "probed")),
        Effect.andThen(probeInSandbox(brain, request)),
      );
    const confirmNoKey = Effect.gen(function* () {
      if ((yield* Ref.get(use)) !== "possibly-keyed") return;
      yield* destroy(worker, name, "it can still hold a provider's key").pipe(
        Effect.tapError((error) =>
          Effect.logError(
            "The preflight sandbox can still hold a provider's key, because the Worker confirmed neither the revocation nor the destruction",
            { worker: worker.address.name, sandbox: name, message: error.message },
          ),
        ),
      );
      yield* Ref.set(use, "absent");
    }).pipe(Effect.withSpan("CloudflareExecutor.confirmNoKey"));
    return { probe, confirmNoKey } satisfies PreflightProbe;
  });
};
