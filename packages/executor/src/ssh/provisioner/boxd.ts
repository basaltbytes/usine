import {
  type BoxdEgressAllowlist,
  boxdSizeParts,
  isBoxdEgressAddress,
  MachineId,
  type WorkerName,
} from "@usine/core/worker";
import { type Brand, DateTime, Effect, Option, Schema } from "effect";
import {
  MachineUnavailableError,
  WorkerCapabilityError,
  type MachineUnavailableReason,
} from "../../executor.ts";
import { AccessRefused } from "../../reattachment.ts";
import type { BoxdProvisioner } from "../model.ts";
import {
  BoxdApi,
  BoxdCallError,
  type BoxdMachine,
  type BoxdPlainTextEndpoint,
  type BoxdUnknownRegion,
} from "./boxd/client.ts";
import { BoxdExec, boxdTransport } from "./boxd/exec.ts";
import { ProviderUnanswered } from "./http.ts";
import {
  attemptTag,
  attemptsFromTag,
  ProviderApiError,
  tagValue,
  type MachineDriver,
  MachineEndpoint,
  type MachineTags,
} from "./model.ts";

const reasonOf = (code: string): MachineUnavailableReason => {
  switch (code) {
    case "UNAVAILABLE":
    case "DEADLINE_EXCEEDED":
      return "unreachable";
    case "RESOURCE_EXHAUSTED":
      return "quota";
    case "UNAUTHENTICATED":
    case "PERMISSION_DENIED":
    case "INVALID_ARGUMENT":
      return "refused";
    default:
      return "provider";
  }
};

/** Whether a later call can outlast `code`: boxd doesn't answer or rate-limits. */
const isTransient = (code: string): boolean => {
  const reason = reasonOf(code);
  return reason === "unreachable" || reason === "quota";
};

/** Whether boxd refused the API key, or the key lacks a permission. */
const refusesKey = (code: string): boolean =>
  code === "UNAUTHENTICATED" || code === "PERMISSION_DENIED";

const terminalStates = new Set(["stopped", "failed", "destroyed"]);

/**
 * How long after the create response a restored machine's resumed processes may still reach hosts
 * outside the allowlist of its spec.
 */
const EGRESS_IN_FORCE = "1 second";

/**
 * The error when boxd accepts an egress allowlist but reports an empty list in effect, which leaves
 * the machine's egress unrestricted.
 */
class BoxdEgressNotApplied extends Schema.TaggedError<
  BoxdEgressNotApplied,
  Brand.Brand<"@usine/executor/boxd/BoxdEgressNotApplied">
>()("BoxdEgressNotApplied", {
  machine: MachineId,
  requested: Schema.Int,
}) {}

/**
 * The error when boxd reports egress entries on a machine that its configured allowlist doesn't
 * list, such as the allowlist of the snapshot that it restores.
 */
class BoxdEgressWider extends Schema.TaggedError<
  BoxdEgressWider,
  Brand.Brand<"@usine/executor/boxd/BoxdEgressWider">
>()("BoxdEgressWider", {
  machine: MachineId,
  unlisted: Schema.Array(Schema.String),
}) {}

/** The entries of `inEffect` that `entries` doesn't list. */
const unlistedEntries = (inEffect: ReadonlyArray<string>, entries: ReadonlyArray<string>) => {
  const listed = new Set(entries);
  return [...new Set(inEffect)].filter((entry) => !listed.has(entry));
};

/** Whether `inEffect` lists exactly the entries of `entries`, in any order. */
const sameEntries = (inEffect: ReadonlyArray<string>, entries: ReadonlyArray<string>) =>
  unlistedEntries(inEffect, entries).length === 0 &&
  unlistedEntries(entries, inEffect).length === 0;

const transientMessage = (worker: WorkerName, failure: BoxdCallError): string =>
  `boxd didn't answer ${failure.operation} for worker "${worker}" at ${failure.url}: ${failure.code}: ${failure.message}. Check that this host reaches ${failure.url}, or wait for the boxd rate limit to reset.`;

/** Returns where boxd keeps `region`, which is `""` when boxd runs in one place. */
const placeOf = (region: string): string =>
  region === "" ? "the only location of the boxd cluster" : `region ${region}`;

/** Returns the configuration fault of `worker`'s boxd provisioner that `message` explains. */
const providerFault = (
  worker: WorkerName,
  message: string,
  cause: Error = new Error(message),
): WorkerCapabilityError =>
  WorkerCapabilityError.make({ worker, capability: "provider", message, cause });

/** Returns the fault of `worker`'s boxd API key, which boxd refuses. */
const keyFault = (worker: WorkerName): WorkerCapabilityError => {
  const message = `boxd refused the API key of worker "${worker}". Create one with boxd auth keys create usine --kind member and set provisioner.token_env.`;
  return providerFault(worker, message, AccessRefused.make({ message }));
};

/** A failure while connecting a boxd Worker to its region. */
export type BoxdConnectFailure = BoxdCallError | BoxdUnknownRegion | BoxdPlainTextEndpoint;

/** Explains a boxd failure at preflight or while connecting to the region, naming the fix. */
export const boxdPreflightError = (
  worker: WorkerName,
  failure: BoxdConnectFailure,
): WorkerCapabilityError => {
  if (failure._tag === "BoxdCallError" && refusesKey(failure.code)) return keyFault(worker);
  return providerFault(
    worker,
    failure._tag === "BoxdPlainTextEndpoint"
      ? `boxd serves the machines of worker "${worker}" at ${failure.endpoint} without TLS, and usine sends the API key over plain HTTP only to a loopback address. Serve that endpoint over TLS, or set provisioner.endpoint and provisioner.region to a cluster and region that use https://.`
      : failure._tag === "BoxdUnknownRegion"
        ? failure.available.length === 0
          ? `boxd lists no regions, so it runs in one place, but worker "${worker}" sets provisioner.region ${failure.region}. Remove provisioner.region from the worker.`
          : `boxd has no region "${failure.region}" with an API endpoint. Set provisioner.region of worker "${worker}" to one of the regions boxd lists: ${failure.available.join(", ")}.`
        : isTransient(failure.code)
          ? transientMessage(worker, failure)
          : `boxd preflight couldn't ${failure.operation}: ${failure.code}: ${failure.message}.${failure.operation === "snapshot" ? " Check the snapshot; build it with boxd snapshots save." : ""}`,
    failure._tag === "BoxdCallError" && reasonOf(failure.code) === "unreachable"
      ? ProviderUnanswered.make({ detail: `${failure.code}: ${failure.message}` })
      : failure,
  );
};

/**
 * Explains a failure while connecting to the region of `worker`: a `MachineUnavailableError`,
 * which the scheduler retries, when boxd doesn't answer or rate-limits, otherwise the
 * `boxdPreflightError`.
 */
export const boxdConnectError = (
  worker: WorkerName,
  failure: BoxdConnectFailure,
): MachineUnavailableError | WorkerCapabilityError =>
  failure._tag === "BoxdCallError" && isTransient(failure.code)
    ? MachineUnavailableError.make({
        worker,
        provider: "boxd",
        reason: reasonOf(failure.code),
        message: transientMessage(worker, failure),
      })
    : boxdPreflightError(worker, failure);

/**
 * Returns the boxd driver for `worker`. Its machines' endpoints are `Exec` endpoints, which run
 * commands through `BoxdExec` with `BoxdApi.execBearer`, so no SSH key is involved: preflight warns that
 * `identityFile`, the worker's `identity_file`, is ignored. Every attempt gets a new machine, so
 * preflight also warns that a set `settings.ignoredReuse` is ignored. A driver retains the create response
 * only until endpoint discovery consumes it.
 */
export const boxdDriverFor = (
  worker: WorkerName,
  settings: BoxdProvisioner,
  identityFile: Option.Option<string> = Option.none(),
) =>
  Effect.gen(function* () {
    const api = yield* BoxdApi;
    const exec = yield* BoxdExec;
    const created = new Map<MachineId, BoxdMachine>();
    const unavailable = (code: string, message: string) =>
      MachineUnavailableError.make({
        worker,
        provider: "boxd",
        reason: reasonOf(code),
        finding: refusesKey(code) ? "refused" : "unknown",
        message,
      });
    const apiError = (operation: string) => (failure: BoxdCallError) =>
      ProviderApiError.make({
        provider: "boxd",
        operation,
        refused: refusesKey(failure.code),
        message: `boxd couldn't ${operation}: ${failure.code}: ${failure.message}`,
      });
    const capability = (message: string) => providerFault(worker, message);
    const verify = Effect.fn("BoxdDriver.verify")(
      function* (_worker: WorkerName, maxConcurrentAttempts: number) {
        const region = Option.getOrElse(settings.region, () => "");
        yield* Effect.annotateCurrentSpan({
          worker,
          region,
          isolated: settings.isolated,
          managedSignIns: settings.managedSignIns,
        });
        if (settings.managedSignIns && settings.isolated)
          return yield* capability(
            `Worker "${worker}" sets provisioner.managed_sign_ins: true with isolated: true; boxd isolated machines receive no sign-ins, so set provisioner.isolated: false.`,
          );
        yield* api.whoami;
        const snapshot = yield* api.snapshot(settings.snapshot);
        if (snapshot.status !== "ready")
          return yield* capability(
            `boxd snapshot "${settings.snapshot}" is ${snapshot.status}; wait for it to be ready or rebuild it with boxd snapshots save.`,
          );
        const served = yield* api.servedRegion;
        if (snapshot.region !== served)
          return yield* capability(
            `boxd snapshot "${settings.snapshot}" is in ${placeOf(snapshot.region)}, but worker "${worker}" creates machines in ${placeOf(served)}. Set provisioner.region to the region of the snapshot, or rebuild the snapshot where the worker creates machines.`,
          );
        const captured = `${snapshot.vcpu}x${snapshot.memoryBytes / 1024 ** 3}`;
        if (Option.isSome(settings.size)) {
          const expected = boxdSizeParts(settings.size.value);
          if (
            snapshot.vcpu !== expected.vcpu ||
            snapshot.memoryBytes !== expected.memoryGib * 1024 ** 3
          )
            return yield* capability(
              `boxd snapshot "${settings.snapshot}" captured ${snapshot.vcpu} vCPU and ${snapshot.memoryBytes / 1024 ** 3} GiB, but provisioner.size is ${settings.size.value}. Rebuild the snapshot at ${settings.size.value}, set size to ${captured}, or remove size to accept the captured size.`,
            );
        }
        const limit = yield* api.orgMachineLimit;
        const addresses = Option.isSome(settings.tailnet)
          ? Option.getOrElse(settings.egress, () => []).filter(isBoxdEgressAddress)
          : [];
        const warnings = [
          ...Option.match(identityFile, {
            onNone: () => [],
            onSome: (file) => [
              `Worker "${worker}" sets identity_file ${file}, which usine ignores: it runs commands on boxd machines through boxd's Exec API with the API key. Remove identity_file from the worker.`,
            ],
          }),
          ...(Option.isSome(settings.ignoredReuse)
            ? [
                `Worker "${worker}" sets provisioner.reuse, which usine ignores: boxd restores each attempt's machine from its snapshot in under a second, so every attempt gets a new machine. Remove provisioner.reuse from the worker.`,
              ]
            : []),
          ...(limit.maxVms - limit.vmCount < maxConcurrentAttempts
            ? [
                `boxd has ${limit.maxVms - limit.vmCount} machine slots available, fewer than max_concurrent_attempts (${maxConcurrentAttempts}). Free machines or request a higher machine limit.`,
              ]
            : []),
          ...(snapshot.storage !== "" && snapshot.storage !== "local"
            ? [
                `boxd snapshot "${settings.snapshot}" is ${snapshot.storage}, and boxd creates machines only from a local snapshot, so machine creation can fail until boxd restores it. Restore the snapshot or rebuild it with boxd snapshots save.`,
              ]
            : []),
          ...(addresses.length > 0
            ? [
                `provisioner.egress admits the addresses ${addresses.join(", ")}, which usine can't check against the gateway. Make sure none of them belongs to GitHub or to a provider the gateway serves, or attempts can reach it without the gateway.`,
              ]
            : []),
        ];
        yield* Effect.logInfo("boxd provisioner verified", {
          worker,
          region: served,
          endpoint: api.endpoint,
          size: captured,
          isolated: settings.isolated,
          managedSignIns: settings.managedSignIns,
          egress: Option.match(settings.egress, {
            onNone: () => "unrestricted",
            onSome: (entries) => `${entries.length} entries`,
          }),
          warnings,
        });
        return { warnings };
      },
      (effect) =>
        effect.pipe(
          Effect.catchTag("BoxdCallError", (failure) =>
            Effect.fail(boxdPreflightError(worker, failure)),
          ),
        ),
    );
    /**
     * Fails when boxd reports new machine `id`, created with `entries` in its spec, unrestricted.
     * Reads the machine when the create response, `machine`, omits it. boxd merges the spec of a
     * restore over the snapshot's, so a snapshot with its own allowlist can leave the machine with
     * entries that `entries` doesn't list. Then this replaces the machine's allowlist with `entries`,
     * fails when boxd still reports another list, and waits until the edit is in force.
     */
    const checkEgress = Effect.fn("BoxdDriver.checkEgress")(function* (
      id: MachineId,
      machine: Option.Option<BoxdMachine>,
      entries: BoxdEgressAllowlist,
    ) {
      yield* Effect.annotateCurrentSpan({ worker, machine: id });
      const inEffect = Option.isSome(machine)
        ? machine.value.egressAllow
        : (yield* api.vm(id)).egressAllow;
      if (inEffect.length === 0)
        return yield* BoxdEgressNotApplied.make({ machine: id, requested: entries.length });
      if (!sameEntries(inEffect, entries)) {
        const replaced = yield* api.setEgressAllow(id, entries);
        if (replaced.length === 0)
          return yield* BoxdEgressNotApplied.make({ machine: id, requested: entries.length });
        if (!sameEntries(replaced, entries))
          return yield* BoxdEgressWider.make({
            machine: id,
            unlisted: unlistedEntries(replaced, entries),
          });
        yield* Effect.logInfo("Replaced the snapshot's egress allowlist on new boxd machine", {
          worker,
          machine: id,
          unlisted: unlistedEntries(inEffect, entries).length,
          entries: replaced.length,
        });
        yield* Effect.sleep(EGRESS_IN_FORCE);
        return;
      }
      yield* Effect.logInfo("Created boxd machine with restricted egress", {
        worker,
        machine: id,
        entries: inEffect.length,
      });
    });
    /**
     * Explains a failed creation of machine `name`. A request that boxd refuses as invalid, such as
     * a reserved name or an allowlist entry, fails the same way on retry, so it is a fault of the
     * worker's configuration.
     */
    const creationError = (name: string, failure: BoxdCallError) =>
      failure.operation === "createFromSnapshot" && failure.code === "INVALID_ARGUMENT"
        ? capability(
            `boxd refused to create machine "${name}" from snapshot "${settings.snapshot}": ${failure.message}. If boxd refuses the name, rename worker "${worker}"; otherwise check its provisioner settings, such as provisioner.egress.`,
          )
        : unavailable(failure.code, `boxd didn't create the machine: ${failure.message}`);
    const create = Effect.fn("BoxdDriver.create")(
      function* (name: string, tags: MachineTags) {
        yield* Effect.annotateCurrentSpan({ worker, attemptId: tags.attempt });
        const result = yield* api.createFromSnapshot({
          snapshot: settings.snapshot,
          name,
          isolated: settings.isolated,
          labels: {
            "usine.instance": tagValue(tags.instance),
            "usine.worker": tagValue(tags.worker),
            "usine.run": tagValue(tags.run),
            "usine.process": tagValue(tags.process),
            "usine.attempt": attemptTag(tags.attempt),
            "usine.attempts": String(tags.attempts),
          },
          egress: Option.getOrElse(settings.egress, () => []),
        });
        const setup = Effect.gen(function* () {
          if (Option.isSome(settings.egress))
            yield* checkEgress(result.id, result.machine, settings.egress.value);
          yield* api.setAutoHibernateTimeout(result.id, 0);
          yield* api.setAutoSuspendTimeout(result.id, 0);
        });
        // Nothing connects to a restricted machine before its allowlist is fully in force. When
        // `checkEgress` replaces the list, it waits again after the edit.
        yield* Effect.all(
          [setup, Option.isSome(settings.egress) ? Effect.sleep(EGRESS_IN_FORCE) : Effect.void],
          { concurrency: "unbounded", discard: true },
        ).pipe(
          Effect.onError(() =>
            api.destroy(result.id).pipe(
              Effect.tap(() =>
                Effect.logInfo("Deleted boxd machine after its setup failed", {
                  worker,
                  machine: result.id,
                }),
              ),
              Effect.tapError((failure) =>
                Effect.logWarning("Could not delete boxd machine after its setup failed", {
                  worker,
                  machine: result.id,
                  code: failure.code,
                }),
              ),
              Effect.ignore,
            ),
          ),
        );
        if (Option.isSome(result.machine)) created.set(result.id, result.machine.value);
        yield* Effect.logInfo("Created boxd machine", {
          worker,
          machine: result.id,
          isolated: settings.isolated,
          managedSignIns: settings.managedSignIns,
        });
        return { id: result.id, hostKey: Option.none<string>() };
      },
      (effect, name) =>
        effect.pipe(
          Effect.catchTags({
            BoxdEgressNotApplied: (failure) =>
              Effect.fail(
                MachineUnavailableError.make({
                  worker,
                  provider: "boxd",
                  reason: "provider",
                  message: `boxd reported unrestricted egress on the new machine created with ${failure.requested} provisioner.egress entries, which usine deleted`,
                }),
              ),
            BoxdEgressWider: (failure) =>
              Effect.fail(
                MachineUnavailableError.make({
                  worker,
                  provider: "boxd",
                  reason: "provider",
                  message: `boxd kept egress entries that provisioner.egress doesn't list on the new machine, which usine deleted: ${failure.unlisted.join(", ")}`,
                }),
              ),
            BoxdCallError: (failure) => Effect.fail(creationError(name, failure)),
          }),
        ),
    );
    const endpointOf = (id: MachineId) =>
      MachineEndpoint.Exec({ machine: id, transport: boxdTransport(exec, id) });
    const endpoint = Effect.fn("BoxdDriver.endpoint")(
      function* (id: MachineId, interval: Effect.Effect<void>) {
        yield* Effect.annotateCurrentSpan({ worker, machine: id });
        let initial = Option.fromUndefinedOr(created.get(id));
        created.delete(id);
        while (true) {
          const machine = Option.isSome(initial) ? initial.value : yield* api.vm(id);
          initial = Option.none();
          if (machine.status === "running") return endpointOf(id);
          if (terminalStates.has(machine.status))
            return yield* MachineUnavailableError.make({
              worker,
              provider: "boxd",
              reason: "capacity",
              finding: "ended",
              message: `The new boxd machine ended in state ${machine.status}`,
            });
          yield* Effect.logDebug("Waiting for boxd machine", {
            worker,
            machine: id,
            status: machine.status,
          });
          yield* interval;
        }
      },
      (effect) =>
        effect.pipe(
          Effect.catchTags({
            BoxdCallError: (failure) =>
              Effect.fail(
                failure.code === "NOT_FOUND"
                  ? MachineUnavailableError.make({
                      worker,
                      provider: "boxd",
                      reason: "capacity",
                      finding: "gone",
                      message: "boxd removed the new machine before it was ready",
                    })
                  : unavailable(
                      failure.code,
                      `boxd couldn't ready the machine: ${failure.message}`,
                    ),
              ),
          }),
        ),
    );
    const refreshEndpoint = Effect.fn("BoxdDriver.refreshEndpoint")(function* (id: MachineId) {
      yield* Effect.annotateCurrentSpan({ worker, machine: id });
      const machine = yield* api.vm(id).pipe(
        Effect.asSome,
        Effect.catchIf(
          (failure) => failure.code === "NOT_FOUND",
          () => Effect.succeed(Option.none<BoxdMachine>()),
        ),
        Effect.mapError(apiError("refresh the machine connection")),
      );
      if (Option.isNone(machine) || terminalStates.has(machine.value.status)) {
        yield* Effect.logInfo("boxd machine is gone", {
          worker,
          machine: id,
          status: Option.isSome(machine) ? machine.value.status : "not found",
        });
        return Option.none<MachineEndpoint>();
      }
      return Option.some(endpointOf(id));
    });
    const remove = Effect.fn("BoxdDriver.remove")(function* (id: MachineId) {
      yield* Effect.annotateCurrentSpan({ worker, machine: id });
      created.delete(id);
      const deleted = yield* api.destroy(id).pipe(
        Effect.as(true),
        Effect.catchIf(
          (failure) => failure.code === "NOT_FOUND",
          () => Effect.succeed(false),
        ),
        Effect.mapError(apiError("delete the machine")),
      );
      yield* deleted
        ? Effect.logInfo("Deleted boxd machine", { worker, machine: id })
        : Effect.logInfo("boxd machine was already deleted", { worker, machine: id });
    });
    const list = Effect.fn("BoxdDriver.list")(function* (
      instance: string,
      listed: Option.Option<WorkerName>,
    ) {
      yield* Effect.annotateCurrentSpan({
        instance,
        worker: Option.getOrElse(listed, () => "all"),
      });
      const selector = [
        `usine.instance=${tagValue(instance)}`,
        ...Option.match(listed, {
          onNone: () => [],
          onSome: (name) => [`usine.worker=${tagValue(name)}`],
        }),
      ];
      return (yield* api.listVms(selector).pipe(Effect.mapError(apiError("list machines")))).map(
        (machine) => ({
          id: machine.id,
          tags: {
            worker: machine.labels["usine.worker"] ?? "",
            run: machine.labels["usine.run"] ?? "",
            process: machine.labels["usine.process"] ?? "",
            attempt: Option.fromUndefinedOr(machine.labels["usine.attempt"]),
          },
          attempts: attemptsFromTag(machine.labels["usine.attempts"]),
          createdAt: DateTime.makeUnsafe(machine.createdAt * 1000),
        }),
      );
    });
    return {
      provider: "boxd",
      verify,
      create,
      endpoint,
      refreshEndpoint,
      remove,
      list,
    } satisfies MachineDriver;
  });
