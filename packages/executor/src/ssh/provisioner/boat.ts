import { MachineId, SshDestination, SshPort, type WorkerName } from "@usine/core/worker";
import { DateTime, Effect, Option, Schema } from "effect";
import {
  MachineUnavailableError,
  type MachineUnavailableReason,
  WorkerCapabilityError,
} from "../../executor.ts";
import type { BoatProvisioner } from "../model.ts";
import {
  findingOf,
  failureText,
  type ProviderFailure,
  providerApiFor,
  ProviderUnanswered,
  refusesToken,
} from "./http.ts";
import {
  attemptTag,
  attemptsFromTag,
  type ListedMachine,
  type MachineDriver,
  MachineEndpoint,
  type MachineTags,
  ProviderApiError,
  tagValue,
} from "./model.ts";

/** Boat's public API. */
export const BOAT_API = "https://boat.dev/api/v1";

/** The prefix of the name of every sandbox that usine creates. */
const NAME_PREFIX = "usine";

const Sandbox = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  state: Schema.String,
  error: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  createdAt: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
});

const SavedSnapshot = Schema.Struct({
  snapshot: Schema.Struct({
    name: Schema.String,
    status: Schema.Literals(["saving", "ready", "failed"]),
  }),
});

const OneSandbox = Schema.Struct({ sandbox: Sandbox });

const SandboxList = Schema.Struct({
  sandboxes: Schema.Array(Sandbox),
  pageInfo: Schema.optionalKey(
    Schema.Struct({ nextCursor: Schema.NullOr(Schema.String), hasMore: Schema.Boolean }),
  ),
});

const SshKey = Schema.Struct({
  machineIp: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  sshUser: Schema.optionalKey(Schema.String),
  sshEndpoint: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  hostKey: Schema.optionalKey(Schema.String),
});

const SandboxConnection = Schema.Struct({
  sandbox: Schema.Struct({
    state: Schema.String,
    ip: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
    sshEndpoint: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  }),
});

const Limits = Schema.Struct({
  canStart: Schema.optionalKey(Schema.Boolean),
  activeSandboxes: Schema.optionalKey(Schema.Int),
  maxActiveSandboxes: Schema.Int.pipe(Schema.NullOr, Schema.optionalKey),
  starts: Schema.optionalKey(
    Schema.Struct({
      unlimited: Schema.optionalKey(Schema.Boolean),
      day: Schema.optionalKey(Schema.Struct({ remaining: Schema.NullOr(Schema.Int) })),
    }),
  ),
  machineTypes: Schema.Struct({
    type: Schema.String,
    available: Schema.Boolean,
    reason: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
  }).pipe(Schema.Array, Schema.optionalKey),
});

/** The states in which a sandbox accepts SSH. */
const RUNNING = new Set(["ready", "idle", "running"]);
/** The states from which a new sandbox never runs. */
const ENDED = new Set(["error", "cancelled", "archiving", "archived"]);

/** Returns the name that carries a sandbox's tags; at most 120 characters, Boat's limit. */
const nameOf = (tags: MachineTags): string =>
  [
    NAME_PREFIX,
    tagValue(tags.instance, 24),
    tagValue(tags.worker, 24),
    tagValue(tags.run, 24),
    tagValue(tags.process, 12),
    attemptTag(tags.attempt),
    String(tags.attempts),
  ].join(" ");

/** Returns the reason a creation failure is retried, by Boat's documented statuses. */
const creationReason = (failure: ProviderFailure): MachineUnavailableReason => {
  if (failure._tag === "ProviderUnanswered") return "unreachable";
  if (failure.status >= 500) return failure.status === 503 ? "capacity" : "provider";
  const code = Option.getOrElse(failure.code, () => "");
  if (code === "rate_limited" || code === "IP_RATE_LIMIT_EXCEEDED") return "provider";
  if (
    failure.status === 402 ||
    code === "limit_reached" ||
    code === "member_limit_reached" ||
    code === "trial_compute_limit_reached" ||
    code === "trial_machine_class_not_allowed" ||
    code === "machine_class_plan_required"
  )
    return "quota";
  if (failure.status === 401 || failure.status === 403 || failure.status === 400) return "refused";
  return "provider";
};

/** Returns where to connect: Boat's `sshEndpoint` forward if set, else the machine's address. */
const destinationOf = (
  answer: typeof SshKey.Type,
): Option.Option<{ readonly host: string; readonly port: Option.Option<SshPort> }> => {
  const forwarded = answer.sshEndpoint ?? undefined;
  if (forwarded !== undefined) {
    const separator = forwarded.lastIndexOf(":");
    const port = Number(forwarded.slice(separator + 1));
    if (separator > 0 && Number.isInteger(port) && port > 0 && port < 65_536)
      return Option.some({
        host: forwarded.slice(0, separator),
        port: Option.some(SshPort.make(port)),
      });
  }
  return Option.map(Option.fromNullishOr(answer.machineIp), (host) => ({
    host,
    port: Option.none(),
  }));
};

const endpointOf = (
  answer: typeof SshKey.Type,
): Effect.Effect<MachineEndpoint, ProviderUnanswered> =>
  Effect.gen(function* () {
    const target = destinationOf(answer);
    if (Option.isNone(target))
      return yield* ProviderUnanswered.make({
        detail: "Boat reported no SSH address for the sandbox",
      });
    const destination = yield* Schema.decodeEffect(SshDestination)(
      `${answer.sshUser ?? "user"}@${target.value.host}`,
    ).pipe(
      Effect.mapError(() =>
        ProviderUnanswered.make({ detail: "Boat reported an invalid SSH destination" }),
      ),
    );
    return MachineEndpoint.Ssh({
      destination,
      port: target.value.port,
      hostKey: Option.fromUndefinedOr(answer.hostKey),
    });
  });

/**
 * Returns the Boat driver for `worker`'s sandboxes (#550). Each sandbox is created with none of
 * the account's secrets (`noEnv`), no snapshots, which Boat can store outside the EU, no command
 * monitoring, and no automatic stop, and the executor deletes it. Its name carries the instance,
 * Worker, Run, creating process, and Attempt, for recovery by earlier releases. `publicKey` is the
 * OpenSSH public key each sandbox authorizes.
 */
export const boatDriverFor = (
  worker: WorkerName,
  settings: BoatProvisioner,
  publicKey: string,
  base: string = BOAT_API,
) =>
  Effect.gen(function* () {
    const api = yield* providerApiFor("boat", base, settings.token);

    const apiError = (operation: string) => (failure: ProviderFailure) =>
      ProviderApiError.make({
        provider: "boat",
        operation,
        refused: creationReason(failure) === "refused" && refusesToken(failure),
        message: `Boat couldn't ${operation}: ${failureText(failure)}`,
      });

    const providerGap = (message: string, cause: unknown) =>
      WorkerCapabilityError.make({ worker, capability: "provider", message, cause });

    const unavailable = (
      reason: MachineUnavailableReason,
      message: string,
      finding: MachineUnavailableError["finding"] = "unknown",
    ) => MachineUnavailableError.make({ worker, provider: "boat", reason, finding, message });

    const verify = Effect.fn("BoatDriver.verify")(
      function* (_worker: WorkerName, maxConcurrentAttempts: number) {
        yield* Effect.annotateCurrentSpan({ worker, maxConcurrentAttempts });
        yield* api.send("GET", "/me");
        if (Option.isSome(settings.snapshot)) {
          const { snapshot } = yield* api
            .send("GET", `/saved-snapshots/${settings.snapshot.value}`)
            .pipe(Effect.flatMap(api.decode(SavedSnapshot, "read the saved snapshot")));
          if (snapshot.status !== "ready")
            return yield* providerGap(
              `Boat snapshot "${settings.snapshot.value}" is ${snapshot.status}; wait for it to be ready or rebuild it.`,
              new Error(`snapshot ${snapshot.status}`),
            );
        }
        const limits = yield* api
          .send("GET", "/limits")
          .pipe(Effect.flatMap(api.decode(Limits, "read the limits")));
        const machineType = limits.machineTypes?.find(({ type }) => type === settings.size);
        if (machineType !== undefined && !machineType.available)
          return yield* providerGap(
            `Boat doesn't offer machine size ${settings.size} to the account of worker "${worker}"${
              machineType.reason === undefined || machineType.reason === null
                ? ""
                : `: ${machineType.reason}`
            }`,
            new Error(`size ${settings.size} unavailable`),
          );
        const maximum = limits.maxActiveSandboxes ?? undefined;
        const warnings = [
          ...(limits.canStart === false
            ? [`Boat reports that the account of worker "${worker}" can't start sandboxes now.`]
            : []),
          ...(maximum !== undefined && maximum < maxConcurrentAttempts
            ? [
                `Boat allows ${String(maximum)} active sandboxes, fewer than max_concurrent_attempts (${String(maxConcurrentAttempts)}).`,
              ]
            : []),
        ];
        yield* Effect.logInfo("Boat provisioner verified", {
          worker,
          size: settings.size,
          canStart: limits.canStart ?? "not reported",
          activeSandboxes: limits.activeSandboxes ?? "not reported",
          maxActiveSandboxes: maximum ?? "not reported",
          startsLeftToday:
            limits.starts?.unlimited === true
              ? "unlimited"
              : (limits.starts?.day?.remaining ?? "not reported"),
        });
        return { warnings };
      },
      (effect) =>
        effect.pipe(
          Effect.catchTags({
            ProviderUnanswered: (failure) =>
              Effect.fail(
                providerGap(
                  `Can't reach the Boat API for worker "${worker}": ${failure.detail}`,
                  failure,
                ),
              ),
            ProviderRefused: (failure) =>
              Effect.fail(
                providerGap(
                  failure.status === 401
                    ? `Boat refused the API key of worker "${worker}". Create one with boat api-key create, and set it in provisioner.token_env.`
                    : `Boat refused a preflight request of worker "${worker}": ${failureText(failure)}`,
                  failure,
                ),
              ),
          }),
        ),
    );

    const create = Effect.fn("BoatDriver.create")(
      function* (name: string, tags: MachineTags) {
        yield* Effect.annotateCurrentSpan({ worker, run: tags.run });
        const response = yield* api.send("POST", "/sandboxes", {
          headers: { "Idempotency-Key": name },
          body: {
            type: settings.size,
            ...Option.match(settings.snapshot, {
              onNone: () => ({}),
              onSome: (from) => ({ from }),
            }),
            name: nameOf(tags),
            ttlSeconds: null,
            noEnv: true,
            snapshots: false,
            monitoring: false,
            failFast: true,
          },
        });
        const created = yield* api.decode(OneSandbox, "create a sandbox")(response);
        return { id: MachineId.make(created.sandbox.id), hostKey: Option.none() };
      },
      (effect) =>
        effect.pipe(
          Effect.catchTags({
            ProviderUnanswered: (failure) =>
              Effect.fail(
                unavailable(
                  "unreachable",
                  `Can't reach the Boat API to create a sandbox: ${failure.detail}`,
                ),
              ),
            ProviderRefused: (failure) =>
              Effect.fail(
                unavailable(
                  creationReason(failure),
                  `Boat didn't create a ${settings.size} sandbox: ${failureText(failure)}`,
                ),
              ),
          }),
        ),
    );

    const endpoint = Effect.fn("BoatDriver.endpoint")(
      function* (id: MachineId, interval: Effect.Effect<void>) {
        yield* Effect.annotateCurrentSpan({ worker, machine: id });
        while (true) {
          const { sandbox } = yield* api
            .send("GET", `/sandboxes/${id}`)
            .pipe(Effect.flatMap(api.decode(OneSandbox, "read the sandbox")));
          if (RUNNING.has(sandbox.state)) break;
          if (ENDED.has(sandbox.state))
            return yield* unavailable(
              "capacity",
              `The new Boat sandbox ended in state ${sandbox.state}${
                sandbox.error === undefined || sandbox.error === null ? "" : `: ${sandbox.error}`
              }`,
              "ended",
            );
          yield* Effect.logDebug("Waiting for the Boat sandbox to be ready", {
            worker,
            machine: id,
            state: sandbox.state,
          });
          yield* interval;
        }
        const answer = yield* api
          .send("POST", `/sandboxes/${id}/sshkey`, { body: { key: publicKey } })
          .pipe(Effect.flatMap(api.decode(SshKey, "add the SSH key")));
        return yield* endpointOf(answer);
      },
      (effect) =>
        effect.pipe(
          Effect.catchTags({
            ProviderUnanswered: (failure) =>
              Effect.fail(
                unavailable(
                  "unreachable",
                  `Can't reach the Boat API to read a new sandbox: ${failure.detail}`,
                ),
              ),
            ProviderRefused: (failure) =>
              Effect.fail(
                unavailable(
                  failure.status === 404 ? "capacity" : creationReason(failure),
                  failure.status === 404
                    ? "Boat removed the new sandbox before it was ready"
                    : `Boat couldn't ready the new sandbox: ${failureText(failure)}`,
                  // Boat also answers 403 for an account limit, which can pass.
                  creationReason(failure) === "quota" ? "unknown" : findingOf(failure),
                ),
              ),
          }),
        ),
    );

    const refreshEndpoint = Effect.fn("BoatDriver.refreshEndpoint")(
      function* (id: MachineId) {
        yield* Effect.annotateCurrentSpan({ worker, machine: id });
        return yield* Effect.gen(function* () {
          const { sandbox } = yield* api
            .send("GET", `/sandboxes/${id}`)
            .pipe(Effect.flatMap(api.decode(SandboxConnection, "read the sandbox connection")));
          if (ENDED.has(sandbox.state)) return Option.none<MachineEndpoint>();
          if (!RUNNING.has(sandbox.state))
            return yield* ProviderUnanswered.make({ detail: `Boat sandbox is ${sandbox.state}` });
          const endpoint = yield* endpointOf({
            machineIp: sandbox.ip ?? null,
            sshEndpoint: sandbox.sshEndpoint ?? null,
          });
          return Option.some(endpoint);
        }).pipe(
          Effect.catchIf(
            (failure) => failure._tag === "ProviderRefused" && failure.status === 404,
            () => Effect.succeedNone,
          ),
          Effect.mapError(apiError("refresh the sandbox connection")),
        );
      },
      (effect) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: "30 seconds",
            orElse: () =>
              ProviderUnanswered.make({ detail: "lookup did not finish within 30 seconds" }).pipe(
                apiError("refresh the sandbox connection"),
                Effect.fail,
              ),
          }),
        ),
    );

    const assign = Effect.fn("BoatDriver.assign")(function* (id: MachineId, tags: MachineTags) {
      yield* Effect.annotateCurrentSpan({ worker, machine: id, attemptId: tags.attempt });
      yield* api
        .send("PATCH", `/sandboxes/${id}`, { body: { name: nameOf(tags) } })
        .pipe(Effect.asVoid, Effect.mapError(apiError("assign the machine to the attempt")));
    });

    const remove = Effect.fn("BoatDriver.remove")(function* (id: MachineId) {
      yield* Effect.annotateCurrentSpan({ worker, machine: id });
      yield* api
        .send("DELETE", `/sandboxes/${id}`, { headers: { "X-Ascii-Confirm-Delete": id } })
        .pipe(
          Effect.asVoid,
          Effect.catchIf(
            (failure) => failure._tag === "ProviderRefused" && failure.status === 404,
            () => Effect.void,
          ),
          Effect.mapError(apiError("delete the sandbox")),
        );
    });

    const list = Effect.fn("BoatDriver.list")(function* (
      instance: string,
      listed: Option.Option<WorkerName>,
    ) {
      yield* Effect.annotateCurrentSpan({
        instance,
        worker: Option.getOrElse(listed, () => "all"),
      });
      const prefix = `${NAME_PREFIX} ${tagValue(instance, 24)} ${Option.match(listed, { onNone: () => "", onSome: (worker) => `${tagValue(worker, 24)} ` })}`;
      const machines: Array<ListedMachine> = [];
      let cursor: string | null = null;
      do {
        const query = new Map([["limit", "200"]]);
        if (cursor !== null) query.set("cursor", cursor);
        const page: typeof SandboxList.Type = yield* api
          .send("GET", "/sandboxes", { query: Object.fromEntries(query) })
          .pipe(
            Effect.flatMap(api.decode(SandboxList, "list sandboxes")),
            Effect.mapError(apiError("list the sandboxes")),
          );
        for (const sandbox of page.sandboxes) {
          if (!sandbox.name.startsWith(prefix)) continue;
          const [, , workerTag = "", run = "", process = "", attempt = "-", attempts] =
            sandbox.name.split(" ");
          machines.push({
            id: MachineId.make(sandbox.id),
            attempts: attemptsFromTag(attempts),
            tags: {
              worker: workerTag,
              run,
              process,
              attempt: attempt === "-" ? Option.none() : Option.some(attempt),
            },
            createdAt: Option.getOrElse(
              Option.flatMap(Option.fromNullishOr(sandbox.createdAt), (at) => DateTime.make(at)),
              () => DateTime.makeUnsafe(0),
            ),
          });
        }
        cursor = page.pageInfo?.hasMore === true ? page.pageInfo.nextCursor : null;
      } while (cursor !== null);
      return machines;
    });

    return {
      provider: "boat",
      verify,
      create,
      endpoint,
      refreshEndpoint,
      assign,
      remove,
      list,
    } satisfies MachineDriver;
  });
