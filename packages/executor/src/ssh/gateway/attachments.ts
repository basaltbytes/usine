import type { BrainSpec, Harness } from "@usine/core/agent/brain";
import type { HarnessCatalog } from "@usine/agents/harness";
import { Harnesses } from "@usine/agents/harness/node";
import { reclaimOnceFor } from "../../remote/reclaim.ts";
import type { RemoteHost } from "@usine/agents/child-host";
import type { AttemptId } from "@usine/core/attempt";
import type { LoopPermissions } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import type { WorkerName } from "@usine/core/worker";
import { AnonymousCredential } from "@usine/gateway";
import { AttachRequest, type AttachmentId, InstallationCredential } from "@usine/gateway/admin";
import { DateTime, Effect, Option, Redacted, Ref, Semaphore } from "effect";
import {
  CodeHost,
  CredentialUnavailableError,
  type ExecutorOperation,
  type WorkerCredential,
} from "../../executor.ts";
import { type RemoteCommands, sendingShell } from "../../remote/commands.ts";
import type { RemoteAccess } from "../../remote/machine.ts";
import { renewableCredential } from "../../renewable-credential.ts";
import { attemptHomeIn, type AttemptHomes } from "../attempt-homes.ts";
import type { MachineGateway, SshMachine } from "../model.ts";
import {
  GH_GATEWAY_SOCKET_DIRECTORY,
  gatewayConfigFiles,
  gatewayEnvironment,
  llmPrefixOf,
} from "./environment.ts";

/**
 * A script that takes path and contents pairs and writes each file, creating its directory.
 * Each file is written to a temporary name and renamed.
 */
const WRITE_FILES_SCRIPT = String.raw`
set -e
while [ "$#" -gt 1 ]; do
  mkdir -p "$(dirname "$1")"
  printf '%s' "$2" > "$1.$$"
  mv "$1.$$" "$1"
  shift 2
done
`.trim();

/** The interval for restoring a live attempt's attachment if gateway state is lost. */
const RESTORE_INTERVAL = "2 minutes";

/** The repository that a preflight's attachment records, which has no credential for it. */
const PREFLIGHT_REPOSITORY = RepositoryName.make("usine/preflight");

/** Longer than a harness has to list its models, so the token outlives the list. */
const PREFLIGHT_ATTACHMENT_LIFETIME = "5 minutes";

interface CurrentAttachment {
  readonly id: AttachmentId;
  readonly credential: WorkerCredential;
}

/** Writes each file of `files` on the machine through `shell`, creating its directory. */
export const writeMachineFiles = (
  commands: RemoteCommands,
  operation: ExecutorOperation,
  shell: RemoteHost,
  files: ReadonlyArray<readonly [path: string, contents: string]>,
) => commands.run(operation, shell, "sh", ["-c", WRITE_FILES_SCRIPT, "sh", ...files.flat()]);

/**
 * Returns the directory of gh's configuration on a Worker behind a Gateway, and the Attempt's
 * harness homes. These directories contain no token.
 */
const configDirectories = (catalog: HarnessCatalog, machine: SshMachine, attemptId: AttemptId) => ({
  ghConfigDirectory: `${machine.workerDirectory}/gh`,
  homes: Object.fromEntries(
    catalog.descriptors.map(({ id }) => [
      id,
      attemptHomeIn(machine.workerDirectory, attemptId, id),
    ]),
  ),
});

/**
 * Grants each Attempt repository access through the Gateway without a token on the machine.
 * Attaches the token, renews it before expiry, re-stores it every two minutes, and
 * detaches it when the scope closes. Creates the home of each harness whose Gateway wiring needs
 * one through `holdAttemptHome`. On first use of a Worker, detaches attachments left by an
 * earlier process.
 */
export const gatewayAttachmentsFor = Effect.fn("SshExecutor.gatewayAttachmentsFor")(function* (
  commands: RemoteCommands,
  holdAttemptHome: AttemptHomes["hold"],
  onDetachFailure: (machine: SshMachine) => Effect.Effect<void>,
) {
  const { catalog } = yield* Harnesses;
  const provider = yield* CodeHost;
  const active = new Set<AttachmentId>();
  const membership = yield* Semaphore.make(1);

  const detachLeftovers = Effect.fn("SshExecutor.detachLeftoverAttachments")(function* (
    machine: Pick<SshMachine, "gateway" | "address">,
  ) {
    const worker = machine.address.name;
    yield* Effect.annotateCurrentSpan({ worker });
    if (Option.isNone(machine.gateway))
      return yield* Effect.logDebug("The Worker has no Gateway to detach leftovers from", {
        worker,
      });
    const { admin, settings } = machine.gateway.value;
    yield* Effect.annotateCurrentSpan({ domain: settings.domain });
    const { attachments } = yield* admin.list;
    const leftovers = attachments.filter(
      (attachment) => attachment.worker === worker && !active.has(attachment.id),
    );
    if (leftovers.length === 0)
      return yield* Effect.logDebug("No earlier process left a Gateway attachment for the Worker", {
        worker,
        domain: settings.domain,
      });
    // Detaches each leftover separately so one failure doesn't stop the others.
    yield* Effect.forEach(
      leftovers,
      ({ id, repository }) =>
        admin.detach(id).pipe(
          Effect.tap(({ detached }) =>
            Effect.logInfo("Detached a Gateway attachment an earlier process left", {
              worker,
              repository,
              attachment: id,
              detached,
            }),
          ),
          Effect.tapError((error) =>
            Effect.logWarning(
              "Could not detach a Gateway attachment an earlier process left; it expires with its token",
              { worker, repository, attachment: id, message: error.message },
            ),
          ),
          Effect.ignore,
        ),
      { discard: true },
    );
  }, membership.withPermit);
  // Caches a failed listing; the leftover attachments expire with their tokens within an hour.
  const reclaim = yield* reclaimOnceFor(
    (machine: Pick<SshMachine, "gateway" | "address">) =>
      `${machine.address.name} ${Option.match(machine.gateway, { onNone: () => "none", onSome: ({ settings }) => settings.destination + " " + settings.adminPort })}`,
    (machine) =>
      detachLeftovers(machine).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Could not list the gateway attachments an earlier process left", {
            worker: machine.address.name,
            message: error.message,
          }),
        ),
        Effect.ignore,
      ),
  );

  const acquire = Effect.fn("SshExecutor.attachToGateway")(function* (
    attemptId: AttemptId,
    worker: WorkerName,
    repository: RepositoryName,
    permissions: LoopPermissions,
    machine: SshMachine,
    gateway: MachineGateway,
    operation: ExecutorOperation,
    brain: Option.Option<BrainSpec>,
  ) {
    const { admin, settings } = gateway;
    const fields = { attemptId, worker, repository, permissions, domain: settings.domain };
    yield* Effect.annotateCurrentSpan(fields);
    const directories = configDirectories(catalog, machine, attemptId);
    const llmPrefixes = yield* Ref.get(gateway.llmPrefixes);
    yield* Effect.annotateCurrentSpan({ llmPrefixes });
    const credentials = yield* Ref.get(gateway.credentials);
    yield* Effect.forEach(Option.toArray(brain), (spec) =>
      Option.match(catalog.modelGatewayProvider(spec, settings.llmProviders), {
        onNone: () =>
          Effect.logInfo(
            "The harness calls no Gateway slot and gets no caller token: the Gateway doesn't hold the provider of the model, or the harness has no Gateway wiring",
            {
              ...fields,
              harness: spec.harness,
              model: spec.model,
              provider: Option.match(catalog.modelProvider(spec), {
                onNone: () => "none",
                onSome: ({ id }) => id,
              }),
            },
          ),
        onSome: (provider) => {
          const credential = credentials[provider.slot] ?? "unreported";
          return Effect.annotateCurrentSpan({
            harness: spec.harness,
            provider: provider.id,
            slot: provider.slot,
            credential,
          }).pipe(
            Effect.andThen(
              Effect.logInfo("Wired the harness to the Gateway slot of the model's provider", {
                ...fields,
                harness: spec.harness,
                model: spec.model,
                provider: provider.id,
                slot: provider.slot,
                prefix: llmPrefixOf(provider, llmPrefixes),
                credential,
              }),
            ),
          );
        },
      }),
    );
    const homes = yield* Effect.forEach(
      catalog.descriptors.filter(
        ({ id, worker }) =>
          Option.exists(worker.credential, ({ home }) => Option.isSome(home)) &&
          catalog.gatewayHolds(id, settings.llmProviders),
      ),
      (descriptor) => holdAttemptHome(machine, attemptId, descriptor, operation),
    );
    yield* writeMachineFiles(
      commands,
      operation,
      machine.shell,
      gatewayConfigFiles({
        catalog,
        domain: settings.domain,
        llmProviders: settings.llmProviders,
        credentials,
        llmPrefixes,
        ...directories,
      }),
    );

    const attached = yield* Ref.make(Option.none<CurrentAttachment>());
    // Serializes publish and restore so the Gateway never gets an older token.
    const turn = yield* Semaphore.make(1);
    yield* Effect.addFinalizer(() =>
      Ref.get(attached).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.logDebug("The Attempt has no Gateway attachment to detach", fields),
            onSome: ({ id }) =>
              admin.detach(id).pipe(
                Effect.tap(({ detached }) =>
                  Effect.logInfo("Detached the Attempt's token from the Gateway", {
                    ...fields,
                    attachment: id,
                    detached,
                  }),
                ),
                Effect.tapError((error) =>
                  Effect.logWarning(
                    "Could not detach the Attempt's token from the Gateway; the attachment expires with the token",
                    { ...fields, attachment: id, message: error.message },
                  ).pipe(Effect.andThen(onDetachFailure(machine))),
                ),
                Effect.ignore,
                Effect.ensuring(
                  Effect.sync(() => {
                    active.delete(id);
                  }),
                ),
              ),
          }),
        ),
      ),
    );

    const requestFor = (credential: WorkerCredential) =>
      AttachRequest.make({
        worker,
        repository,
        credential: InstallationCredential.make({ token: credential.value }),
        expiresAt: credential.expiresAt,
      });

    const publish = Effect.fn("SshExecutor.publishAttachment")(
      function* (credential: WorkerCredential) {
        yield* Effect.annotateCurrentSpan(fields);
        const current = yield* Ref.get(attached);
        const answer = yield* Option.match(current, {
          onNone: () => admin.attach(requestFor(credential)),
          onSome: ({ id }) => admin.renew(id, requestFor(credential)),
        }).pipe(
          Effect.mapError((cause) =>
            CredentialUnavailableError.make({
              repository,
              reason: "unreachable",
              message: cause.message,
              cause,
            }),
          ),
        );
        active.add(answer.attachment.id);
        yield* Ref.set(attached, Option.some({ id: answer.attachment.id, credential }));
        yield* Effect.annotateCurrentSpan({ attachment: answer.attachment.id });
        yield* Effect.logInfo(
          Option.isNone(current)
            ? "Attached the Attempt's token to the Gateway"
            : "Renewed the Attempt's attachment on the Gateway",
          {
            ...fields,
            attachment: answer.attachment.id,
            expiresAt: DateTime.formatIso(answer.attachment.expiresAt),
          },
        );
        return answer.callerToken;
      },
      membership.withPermit,
      // Scope closure waits for an in-flight attach, so the detach has the attachment ID.
      turn.withPermits(1),
      Effect.uninterruptible,
    );

    // Re-create missing state under the same ID and caller token, including on older gateways.
    const restore = Effect.fn("SshExecutor.restoreAttachment")(
      function* () {
        yield* Effect.annotateCurrentSpan(fields);
        const current = yield* Ref.get(attached);
        if (Option.isNone(current)) return;
        const { id, credential } = current.value;
        yield* Effect.annotateCurrentSpan({ attachment: id });
        yield* admin.renew(id, requestFor(credential));
        yield* Effect.logDebug("Confirmed the Attempt's attachment on the Gateway", {
          ...fields,
          attachment: id,
        });
      },
      turn.withPermits(1),
      Effect.uninterruptible,
    );

    const credential = yield* renewableCredential(
      provider.credential,
      repository,
      attemptId,
      permissions,
      { name: worker, kind: "ssh" },
      publish,
    );
    const callerToken = credential.published;
    // Forked after renewal so scope closure stops it before the token is wiped and detached.
    yield* Effect.forever(
      Effect.sleep(RESTORE_INTERVAL).pipe(
        Effect.andThen(restore()),
        Effect.tapError((error) =>
          Effect.logWarning(
            "Could not confirm the Attempt's attachment on the Gateway; will retry",
            {
              ...fields,
              message: error.message,
            },
          ),
        ),
        Effect.ignore,
      ),
    ).pipe(Effect.forkScoped);
    const { exported, sent } = gatewayEnvironment({
      // The caller token goes only to a harness whose model's provider slot the Gateway holds.
      harness: Option.map(
        Option.filter(brain, (spec) =>
          Option.isSome(catalog.modelGatewayProvider(spec, settings.llmProviders)),
        ),
        ({ harness }) => harness,
      ),
      catalog,
      domain: settings.domain,
      egress: settings.egress,
      llmProviders: settings.llmProviders,
      credentials,
      llmPrefixes,
      ...directories,
      callerToken,
    });
    return {
      shell: sendingShell(machine.shell, sent),
      secrets: sent,
      apiKeyHarnesses: new Set(),
      readOnlyPaths: [directories.ghConfigDirectory, GH_GATEWAY_SOCKET_DIRECTORY],
      writableMounts: homes.map((home) => ({ source: home, destination: home })),
      environment: exported,
      gitEnvironment: exported,
      refresh: credential.refresh(),
      scrub: (text) => credential.scrub(text).replaceAll(Redacted.value(callerToken), "[REDACTED]"),
    } satisfies RemoteAccess;
  });

  /**
   * Attaches a caller token for `harness` in a preflight of `worker` until the scope closes, and returns it. The
   * attachment has no repository credential: the token only calls the Gateway's model slots, with
   * the credential that Attempts use there.
   */
  const attachPreflight = Effect.fn("SshExecutor.attachPreflight")(function* (
    worker: WorkerName,
    { admin, settings }: MachineGateway,
    harness: Harness,
  ) {
    const fields = { worker, harness, domain: settings.domain };
    yield* Effect.annotateCurrentSpan(fields);
    const { callerToken, attachment } = yield* Effect.acquireRelease(
      DateTime.now.pipe(
        Effect.flatMap((now) =>
          admin.attach(
            AttachRequest.make({
              worker,
              repository: PREFLIGHT_REPOSITORY,
              credential: AnonymousCredential.make(),
              expiresAt: DateTime.addDuration(now, PREFLIGHT_ATTACHMENT_LIFETIME),
            }),
          ),
        ),
        Effect.tap(({ attachment }) => Effect.sync(() => active.add(attachment.id))),
        membership.withPermit,
      ),
      ({ attachment }) =>
        admin.detach(attachment.id).pipe(
          Effect.tap(({ detached }) =>
            Effect.logInfo("Detached a preflight's caller token from the Gateway", {
              ...fields,
              attachment: attachment.id,
              detached,
              reason: "The preflight read the harness's models, or failed to",
            }),
          ),
          Effect.tapError((error) =>
            Effect.logWarning("Could not detach a preflight's Gateway attachment; it expires", {
              ...fields,
              attachment: attachment.id,
              message: error.message,
            }),
          ),
          Effect.ignore,
          Effect.ensuring(Effect.sync(() => active.delete(attachment.id))),
        ),
    );
    yield* Effect.logInfo("Attached a preflight's caller token to the Gateway", {
      ...fields,
      attachment: attachment.id,
      expiresAt: DateTime.formatIso(attachment.expiresAt),
      reason: "The harness lists the models that the Gateway's credential offers",
    });
    return callerToken;
  });

  return { acquire, reclaim, attachPreflight };
});
