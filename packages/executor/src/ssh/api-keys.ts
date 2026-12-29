import type { HarnessCatalog, HarnessCredential, HarnessDescriptor } from "@usine/agents/harness";
import type { BrainSpec, Harness } from "@usine/core/agent/brain";
import type { ModelProvider } from "@usine/core/agent/provider";
import type { AttemptId } from "@usine/core/attempt";
import { Effect, Option, Redacted } from "effect";
import type { ExecutorOperation } from "../executor.ts";
import { type RemoteCommands, sendingShell } from "../remote/commands.ts";
import type { MachineCredentialRoute, RemoteAccess } from "../remote/machine.ts";
import { type AttemptHomes, attemptHomeIn } from "./attempt-homes.ts";
import { writeMachineFiles } from "./gateway/attachments.ts";
import {
  hasBoxdManagedSignIns,
  type MachineGateway,
  type SshMachine,
  type SshWorkerAddress,
} from "./model.ts";

/**
 * Returns whether the Gateway holds the slot of the provider of `brain`'s model, and so injects the
 * credential that each Attempt's session of `brain` uses.
 */
const gatewayHolds = (
  catalog: HarnessCatalog,
  gateway: Option.Option<Pick<MachineGateway, "settings">>,
  brain: BrainSpec,
): boolean =>
  Option.exists(gateway, ({ settings }) =>
    Option.isSome(catalog.modelGatewayProvider(brain, settings.llmProviders)),
  );

/** A provider API key that an Attempt gets, and its provider. */
export interface ProvisionedApiKey {
  readonly provider: ModelProvider;
  readonly key: Redacted.Redacted<string>;
}

/**
 * Returns the API key that each Attempt on a Worker's machine gets for `brain`: the provisioner's
 * key for the provider of its model, if an attempt API key reaches that provider. `None` if the
 * Worker isn't provisioned, the provisioner sets no such key, the provider is gateway-only, or the
 * Gateway holds the provider's slot.
 */
export const provisionedApiKey = (
  catalog: HarnessCatalog,
  worker: {
    readonly address: SshWorkerAddress;
    readonly gateway: Option.Option<Pick<MachineGateway, "settings">>;
  },
  brain: BrainSpec,
): Option.Option<ProvisionedApiKey> => {
  const { machine } = worker.address;
  if (machine._tag !== "Provisioned" || gatewayHolds(catalog, worker.gateway, brain))
    return Option.none();
  const { apiKeys } = machine.provisioner;
  return Option.flatMap(catalog.get(brain.harness), ({ apiKeyProviders }) =>
    Option.flatMap(
      Option.filter(catalog.modelProvider(brain), ({ id }) =>
        apiKeyProviders.some((reached) => reached.id === id),
      ),
      (provider) =>
        Option.map(Option.fromUndefinedOr(apiKeys[provider.id]), (key) => ({ provider, key })),
    ),
  );
};

/** Returns whether `harness` supports `host-login` inside a worker container. */
const supportsContainerHostLogin = (catalog: HarnessCatalog, harness: Harness): boolean =>
  Option.exists(catalog.get(harness), ({ capabilities }) =>
    capabilities.some(
      (profile) =>
        profile.placements.includes("container") && profile.credentials.includes("host-login"),
    ),
  );

/**
 * Returns how each Attempt's session of `brain` authenticates on a Worker's machine: through the
 * Gateway if it holds the slot of the model's provider; on a provisioned Worker, with the
 * provisioner's API key if set, with `host-login` only when boxd-managed sign-ins are enabled and
 * the harness supports `host-login` in containers, and `"api-key"` otherwise so containers never
 * mount host login files unless opted in; and on a long-lived Worker, with the SSH user's login.
 */
export const machineCredentialRoute = (
  catalog: HarnessCatalog,
  worker: {
    readonly address: SshWorkerAddress;
    readonly gateway: Option.Option<Pick<MachineGateway, "settings">>;
  },
  brain: BrainSpec,
): MachineCredentialRoute => {
  if (gatewayHolds(catalog, worker.gateway, brain)) return "gateway";
  if (worker.address.machine._tag !== "Provisioned") return "host-login";
  if (Option.isSome(provisionedApiKey(catalog, worker, brain))) return "api-key";
  return hasBoxdManagedSignIns(worker.address) && supportsContainerHostLogin(catalog, brain.harness)
    ? "host-login"
    : "api-key";
};

/** A harness that gets a provider API key, and the recipe of its configuration. */
interface KeyedHarness extends ProvisionedApiKey {
  readonly descriptor: HarnessDescriptor;
  readonly credential: HarnessCredential;
}

/** Returns the harness of `brain` with its key, on the `api-key` route of `machineCredentialRoute`. */
export const keyedHarness = (
  catalog: HarnessCatalog,
  machine: SshMachine,
  brain: BrainSpec,
): Option.Option<KeyedHarness> =>
  Option.flatMap(catalog.get(brain.harness), (descriptor) =>
    Option.map(
      Option.all({
        credential: descriptor.worker.credential,
        provisioned: provisionedApiKey(catalog, machine, brain),
      }),
      ({ credential, provisioned }) => ({ descriptor, credential, ...provisioned }),
    ),
  );

/**
 * Returns the configuration files, the variables, and the secrets that authenticate a harness with
 * its key. `home` is the directory of its configuration, or `""` if it needs none.
 */
export const renderApiKey = ({ credential, provider, key }: KeyedHarness, home: string) => ({
  ...credential.apiKey.render(credential.apiKeyBaseUrl(provider), home),
  secrets: { [credential.apiKey.tokenVariable]: key },
});

/** Adds the provisioner's API key for `brain`'s model, and its attempt configuration. */
export const withApiKeys = Effect.fn("SshExecutor.withApiKeys")(function* (
  catalog: HarnessCatalog,
  commands: RemoteCommands,
  holdAttemptHome: AttemptHomes["hold"],
  machine: SshMachine,
  attemptId: AttemptId,
  access: RemoteAccess,
  operation: ExecutorOperation,
  brain: Option.Option<BrainSpec>,
) {
  yield* Effect.annotateCurrentSpan({ attemptId, worker: machine.address.name });
  const keyed = Option.toArray(
    Option.flatMap(brain, (spec) => keyedHarness(catalog, machine, spec)),
  );
  if (keyed.length === 0) {
    yield* Effect.logDebug("No attempt API keys to inject", {
      attemptId,
      worker: machine.address.name,
    });
    return access;
  }
  const wirings = yield* Effect.forEach(keyed, (harness) =>
    Effect.gen(function* () {
      const { descriptor, credential } = harness;
      const homes = yield* Effect.forEach(Option.toArray(credential.home), () =>
        Effect.gen(function* () {
          const home = attemptHomeIn(machine.workerDirectory, attemptId, descriptor.id);
          // Mounted already if the Gateway holds a slot of the harness; a repeated mount
          // destination stops the container from starting.
          if (access.writableMounts.some(({ source }) => source === home)) {
            yield* Effect.logInfo("Reused the harness home that the Attempt already mounts", {
              attemptId,
              worker: machine.address.name,
              harness: descriptor.id,
              home,
            });
            return { home, held: false };
          }
          return {
            home: yield* holdAttemptHome(machine, attemptId, descriptor, operation),
            held: true,
          };
        }),
      );
      const wiring = renderApiKey(harness, homes[0]?.home ?? "");
      if (wiring.files.length > 0)
        yield* writeMachineFiles(commands, operation, machine.shell, wiring.files);
      return { wiring, held: homes.filter(({ held }) => held).map(({ home }) => home) };
    }),
  );
  const secrets: Readonly<Record<string, Redacted.Redacted<string>>> = Object.assign(
    {},
    ...wirings.map(({ wiring }) => wiring.secrets),
  );
  yield* Effect.logInfo("Prepared attempt API-key wiring", {
    attemptId,
    worker: machine.address.name,
    harnesses: keyed.map(({ descriptor }) => descriptor.id),
    providers: keyed.map(({ provider }) => provider.id),
  });
  const values = Object.values(secrets).map(Redacted.value);
  return {
    ...access,
    // An Attempt container gets the secrets when it starts; without one, the SSH connection
    // sends them.
    shell: sendingShell(access.shell, secrets),
    secrets: { ...access.secrets, ...secrets },
    apiKeyHarnesses: new Set([
      ...access.apiKeyHarnesses,
      ...keyed.map(({ descriptor }) => descriptor.id),
    ]),
    writableMounts: [
      ...access.writableMounts,
      ...wirings.flatMap(({ held }) => held.map((home) => ({ source: home, destination: home }))),
    ],
    environment: {
      ...access.environment,
      ...Object.assign({}, ...wirings.map(({ wiring }) => wiring.environment)),
    },
    scrub: (text: string) =>
      values.reduce(
        (scrubbed, value) => scrubbed.replaceAll(value, "<redacted>"),
        access.scrub(text),
      ),
  } satisfies RemoteAccess;
});
