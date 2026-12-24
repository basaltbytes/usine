import type { RemoteHost } from "@usine/agents/child-host";
import type { HarnessCatalog } from "@usine/agents/harness";
import type { BrainSpec } from "@usine/core/agent/brain";
import type { WorkerName } from "@usine/core/worker";
import type { CallerToken } from "@usine/gateway/admin";
import { Effect, Option, Ref, type Scope } from "effect";
import { redactedValues, type RemoteCommands, sendingShell } from "../remote/commands.ts";
import { gatewayHolds, provisionedApiKey } from "./api-keys.ts";
import type { GatewayAdminError } from "./gateway/admin.ts";
import { writeMachineFiles } from "./gateway/attachments.ts";
import {
  gatewayEnvironment,
  gatewayExportedEnvironment,
  gatewayHarnessFiles,
} from "./gateway/environment.ts";
import type { MachineGateway, SshMachine } from "./model.ts";

/**
 * Returns a function that gives the shell through which a harness lists the models of a brain in a
 * Worker's preflight: `shell`, on the machine or in a container on it, with the credential that an
 * Attempt's session of the brain gets.
 *
 * - If the Gateway holds the slot of the model's provider, a caller token of its own.
 * - If the provisioner sets an API key for the provider, that key.
 * - Otherwise, the SSH user's login, with the Gateway's forward proxy if the Worker has a Gateway.
 *
 * The harness's configuration goes to a temporary directory. The scope's closure removes the
 * directory and the token. Returns `None` if the credential can't be prepared, so that the harness
 * lists no models rather than those of another credential.
 */
export const modelHostFor =
  (
    catalog: HarnessCatalog,
    commands: RemoteCommands,
    attachPreflight: (
      worker: WorkerName,
      gateway: MachineGateway,
    ) => Effect.Effect<CallerToken, GatewayAdminError, Scope.Scope>,
  ) =>
  (machine: SshMachine, shell: RemoteHost) => {
    const worker = machine.address.name;
    /** Creates a directory for the harness's configuration, if its credential needs one. */
    const temporaryHome = Effect.fn("SshExecutor.temporaryHarnessHome")(function* (
      brain: BrainSpec,
    ) {
      yield* Effect.annotateCurrentSpan({ worker, harness: brain.harness });
      const needed = Option.exists(
        catalog.get(brain.harness),
        ({ worker: { credential } }) =>
          Option.isSome(credential) && Option.isSome(credential.value.home),
      );
      if (!needed) return "";
      return yield* Effect.acquireRelease(
        commands
          .run("preflight", shell, "mktemp", ["-d"])
          .pipe(Effect.map((directory) => directory.trim())),
        (directory) =>
          commands.run("preflight", shell, "rm", ["-rf", directory]).pipe(
            Effect.tapError((error) =>
              Effect.logWarning("Could not remove a preflight's harness configuration", {
                worker,
                directory,
                message: error.message,
              }),
            ),
            Effect.ignore,
          ),
      );
    });

    const behindGateway = Effect.fn("SshExecutor.modelHostBehindGateway")(function* (
      brain: BrainSpec,
      gateway: MachineGateway,
    ) {
      yield* Effect.annotateCurrentSpan({ worker, harness: brain.harness });
      const callerToken = yield* attachPreflight(worker, gateway);
      const home = yield* temporaryHome(brain);
      const options = {
        ...gateway.settings,
        catalog,
        credentials: yield* Ref.get(gateway.credentials),
        llmPrefixes: yield* Ref.get(gateway.llmPrefixes),
        ghConfigDirectory: `${machine.workerDirectory}/gh`,
        homes: { [brain.harness]: home },
      };
      const files = gatewayHarnessFiles(options, brain.harness);
      if (files.length > 0) yield* writeMachineFiles(commands, "preflight", shell, files);
      const { exported, sent } = gatewayEnvironment({
        ...options,
        harness: Option.some(brain.harness),
        callerToken,
      });
      return sendingShell(shell, { ...redactedValues(exported), ...sent });
    });

    const withOwnCredential = Effect.fn("SshExecutor.modelHostWithOwnCredential")(function* (
      brain: BrainSpec,
    ) {
      yield* Effect.annotateCurrentSpan({ worker, harness: brain.harness });
      const proxied = Option.match(machine.gateway, {
        onNone: () => ({}),
        onSome: ({ settings }) =>
          gatewayExportedEnvironment({ ...settings, catalog }, `${machine.workerDirectory}/gh`),
      });
      const keyed = Option.all({
        provisioned: provisionedApiKey(catalog, machine, brain),
        credential: Option.flatMap(
          catalog.get(brain.harness),
          (descriptor) => descriptor.worker.credential,
        ),
      });
      if (Option.isNone(keyed)) return sendingShell(shell, redactedValues(proxied));
      const { provisioned, credential } = keyed.value;
      const home = yield* temporaryHome(brain);
      const { files, environment } = credential.apiKey.render(
        credential.apiKeyBaseUrl(provisioned.provider),
        home,
      );
      if (files.length > 0) yield* writeMachineFiles(commands, "preflight", shell, files);
      return sendingShell(shell, {
        ...redactedValues({ ...proxied, ...environment }),
        [credential.apiKey.tokenVariable]: provisioned.key,
      });
    });

    return (brain: BrainSpec): Effect.Effect<Option.Option<RemoteHost>, never, Scope.Scope> =>
      Option.match(
        Option.filter(machine.gateway, () => gatewayHolds(catalog, machine.gateway, brain)),
        {
          onNone: () => withOwnCredential(brain),
          onSome: (gateway) => behindGateway(brain, gateway),
        },
      ).pipe(
        Effect.asSome,
        Effect.catch((error) =>
          Effect.logInfo(
            "Could not prepare the credential for a harness's model list; the preflight reads none",
            { worker, harness: brain.harness, message: error.message },
          ).pipe(Effect.as(Option.none())),
        ),
      );
  };
