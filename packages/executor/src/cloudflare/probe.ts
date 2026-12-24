import type { Harnesses, ModelHost } from "@usine/agents/harness/node";
import type { SandboxName } from "@usine/cloudflare";
import type { BrainSpec, Harness } from "@usine/core/agent/brain";
import { type DateTime, Effect, Option, Ref } from "effect";
import type { ExecutorOperationError } from "../executor.ts";
import { agentsHarnessProbe, type HarnessProbe } from "../harness-preflight.ts";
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
  /** Destroys the sandbox and creates one without credentials under its name. */
  readonly replace: (
    worker: CloudflareWorker,
    name: SandboxName,
    reason: string,
  ) => Effect.Effect<void, ExecutorOperationError>;
}

/**
 * Returns a function that gives the probe of a preflight's brains in its sandbox, in which only a
 * model list gets a credential. If the Worker didn't confirm that it revoked the last one, the next
 * probe replaces the sandbox before it runs a command there, and fails if it can't.
 */
export const preflightProbeFor = ({
  harnesses,
  issueTime,
  environmentOf,
  revoke,
  replace,
}: PreflightSandbox) => {
  /**
   * Gives the sandbox `name` the key of the provider of `brain`'s model until the scope closes, and
   * returns its shell with the environment of the Attempt's sessions. The sandbox can't reach
   * GitHub or another provider. `keyed` is true from the grant until the Worker confirms the
   * revocation. Returns `None`, with the reason logged, if the grant fails.
   */
  const acquireModelHost = Effect.fn("CloudflareExecutor.acquireModelHost")(function* (
    worker: CloudflareWorker,
    name: SandboxName,
    brain: BrainSpec,
    keyed: Ref.Ref<boolean>,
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
      revoke(worker, name, fields, "the preflight runs no other command in this sandbox").pipe(
        Effect.flatMap((revoked) => Ref.set(keyed, !revoked)),
      ),
    );
    yield* Ref.set(keyed, true);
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
    const keyed = yield* Ref.make(false);
    const probe = sandboxProbe(harnesses, worker, name, (brain) =>
      acquireModelHost(worker, name, brain, keyed),
    );
    const withoutKey = Effect.gen(function* () {
      if (!(yield* Ref.get(keyed))) return;
      yield* replace(worker, name, "it can still hold a provider's key");
      yield* Ref.set(keyed, false);
    });
    return ((brain, login) =>
      withoutKey.pipe(Effect.andThen(probe(brain, login)))) satisfies HarnessProbe;
  });
};
