// @module-tag timing
import { Code, ConnectError, createRouterTransport } from "@connectrpc/connect";
import { assert, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import type { AttemptRecovery } from "@usine/core/attempt/salvage";
import { WorkerRoot } from "@usine/core/worker";
import { DateTime, Deferred, Effect, Fiber, Option, Predicate, Redacted, Schema } from "effect";
import type { CommandLine } from "effect/process";
import { TestClock } from "effect/testing";
import {
  type AttemptConnections,
  CheckoutRequest,
  Executor,
  ExecutorOperationError,
  WorkerMachines,
} from "../../../src/executor.ts";
import { BoxdApi as BoxdService } from "../../../src/ssh/provisioner/boxd/api-pb.ts";
import type { BoxdApiLayer } from "../../../src/ssh/provisioner/boxd/client.ts";
import { boxdApiLayer } from "../../../src/ssh/provisioner/boxd/grpc-client.ts";
import { attemptTag } from "../../../src/ssh/provisioner/model.ts";
import type { SshWorkerAddress } from "../../../src/ssh/model.ts";
import { SshWorkers } from "../../../src/ssh/ssh.ts";
import { AccessRefused, CheckoutGone } from "../../../src/reattachment.ts";
import { failureAtLimit } from "../../checkout/support.ts";
import { ADDRESS, fakeMachine, INSTANCE, request, WORKER } from "../support.ts";
import {
  boatAddress,
  boxdAddress,
  failedReattachment,
  hetznerAddress,
  MACHINE_RUN,
  RUN,
  runtimeOf,
  sink,
  pinnedEarlier,
} from "./fixtures.ts";
import { fakeProviders } from "./fake-providers.ts";

/** Returns the command's arguments with any `Redacted` value revealed. */
const plainArgs = (command: { readonly args: ReadonlyArray<CommandLine.Word> }): Array<string> =>
  command.args.map((arg) => (Redacted.isRedacted(arg) ? Redacted.value(arg) : arg));

/** A failed Attempt of an earlier process, which ran on the retained server 21. */
const attempt: AttemptRecovery = {
  attemptId: request.attemptId,
  worker: WORKER,
  repository: request.repository,
  ref: request.salvageRef,
  permissions: "write",
  succeeded: false,
  open: false,
  rejected: Option.none(),
};

/** Lists server 21 as the retained machine of `attempt` from an earlier process. */
const retainEarlierServer = (providers: ReturnType<typeof fakeProviders>) =>
  providers.hetzner.servers.set(21, {
    id: 21,
    name: "usine-eu-one-21",
    status: "running",
    created: DateTime.formatIso(DateTime.nowUnsafe()),
    labels: {
      "usine-instance": INSTANCE,
      "usine-worker": WORKER,
      "usine-run": RUN,
      "usine-process": "earlier00000",
      "usine-attempt": attemptTag(request.attemptId),
    },
    privateIp: undefined,
    publicIp: "203.0.113.91",
    startingReads: 0,
  });

/** Records that `attempt` connected to the retained server. */
const earlierConnection: AttemptConnections<SshWorkerAddress> = {
  read: (attemptId) =>
    Effect.succeed(attemptId === request.attemptId ? Option.some(hetznerAddress) : Option.none()),
  write: () => Effect.void,
  remove: () => Effect.void,
};

// An unreadable record also covers an unchanged connection once it reads again.
for (const connection of ["replaced", "restarted", "unreadable"] as const) {
  it.live(
    `recovers an earlier process's attempt before deleting its machine (connection: ${connection})`,
    () => {
      const machine = fakeMachine();
      machine.state.cacheExists = true;
      const providers = fakeProviders();
      let unreadable = connection === "unreadable";
      return Effect.gen(function* () {
        const executor = yield* Executor;
        pinnedEarlier(machine, 21);
        retainEarlierServer(providers);
        const machines = yield* WorkerMachines;
        if (unreadable) {
          const adoptedMachine = yield* machines.adopt(WORKER, request.attemptId);
          assert.isTrue(Option.isNone(adoptedMachine));
          yield* machines.sweep;
          assert.isTrue(
            providers.hetzner.servers.has(21),
            "an unreadable connection protects its retained machine",
          );
          unreadable = false;
        }
        const hold =
          connection === "replaced"
            ? yield* machines.adopt(WORKER, request.attemptId)
            : Option.none();
        if (connection === "replaced") {
          assert.isTrue(Option.isSome(hold));
          yield* (yield* SshWorkers).addWorker({
            ...ADDRESS,
            root: WorkerRoot.make("/srv/replacement"),
          });
        }
        machine.state.salvage = "dirty";
        let salvages = 0;
        const found = yield* executor.recover(
          attempt,
          {
            ...sink,
            salvage: () =>
              Effect.sync(() => {
                salvages += 1;
              }),
          },
          Effect.succeed(request.commitAuthor),
        );
        assert.strictEqual(found, "found");
        assert.strictEqual(salvages, 1, "the original checkout is salvaged before deletion");
        if (Option.isSome(hold)) {
          assert.isTrue(providers.hetzner.servers.has(21), "the occupied slot retains its machine");
          yield* machines.release(hold.value);
        }
        assert.isTrue(
          machine.state.calls.some(({ command }) => command.args.includes("usine@203.0.113.91")),
          "the recovery ran on the Attempt's machine",
        );
        assert.strictEqual(providers.hetzner.servers.size, 0, "the machine is deleted after");
        machine.state.cacheExists = false;
        // An Attempt whose machine is gone has nothing to reconcile, and neither has one whose
        // checkout is gone from a fixed address's machine.
        const second = yield* executor.recover(
          {
            ...attempt,
            attemptId: AttemptId.make("remote-run/execute/2"),
          },
          sink,
          Effect.succeed(request.commitAuthor),
        );
        assert.strictEqual(second, "gone");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          runtimeOf(
            machine,
            providers,
            connection === "restarted"
              ? { ...ADDRESS, root: WorkerRoot.make("/srv/replacement") }
              : hetznerAddress,
            {
              attemptConnections: {
                read: (attemptId) =>
                  unreadable
                    ? Effect.fail(
                        ExecutorOperationError.make({
                          operation: "prepare",
                          message: "Corrupt connection record",
                          cause: new Error("invalid JSON"),
                        }),
                      )
                    : Effect.succeed(
                        attemptId === request.attemptId
                          ? Option.some(hetznerAddress)
                          : Option.none(),
                      ),
                write: () => Effect.void,
                remove: () => Effect.void,
              },
            },
          ),
        ),
      );
    },
  );
}

it.live(
  "keeps a machine created for an Attempt whose checkout is gone as a leftover until the machine is deleted",
  () => {
    const machine = fakeMachine();
    machine.state.cacheExists = false;
    const providers = fakeProviders();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      pinnedEarlier(machine, 21);
      retainEarlierServer(providers);
      const found = yield* executor.recover(attempt, sink, Effect.succeed(request.commitAuthor));
      assert.strictEqual(found, "found");
      assert.strictEqual(providers.hetzner.servers.size, 0, "the machine is deleted after");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        runtimeOf(machine, providers, hetznerAddress, { attemptConnections: earlierConnection }),
      ),
    );
  },
);

// The checkout's existence check decides whether the machine is deleted: without an answer, the
// recovery fails, and the machine keeps the checkout for a later one.
it.live.each([{ holder: "the recovery" }, { holder: "the slot of its reattachment" }])(
  "keeps the machine of an Attempt whose checkout the recovery can't inspect (held by $holder)",
  ({ holder }) => {
    const machine = fakeMachine();
    machine.state.cacheExists = true;
    machine.state.testDisconnects = true;
    const providers = fakeProviders();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const machines = yield* WorkerMachines;
      pinnedEarlier(machine, 21);
      retainEarlierServer(providers);
      const hold =
        holder === "the recovery"
          ? Option.none()
          : yield* machines.adopt(WORKER, request.attemptId);
      let salvages = 0;
      const recovery = executor.recover(
        attempt,
        {
          ...sink,
          salvage: () =>
            Effect.sync(() => {
              salvages += 1;
            }),
        },
        Effect.succeed(request.commitAuthor),
      );
      const error = yield* recovery.pipe(Effect.flip);
      assert.include(error.message, "Can't reach");
      assert.strictEqual(salvages, 0);
      assert.isFalse(
        machine.state.calls.some(
          ({ command }) =>
            plainArgs(command).some((arg) => arg.includes("'rm'")) ||
            plainArgs(command).some((arg) => arg.includes("'worktree' 'remove'")),
        ),
        "nothing removes the checkout",
      );
      if (Option.isSome(hold)) yield* machines.release(hold.value);
      yield* machines.sweep;
      assert.isTrue(providers.hetzner.servers.has(21), "the machine stays for a later recovery");

      machine.state.testDisconnects = false;
      machine.state.salvage = "dirty";
      yield* recovery;
      assert.strictEqual(salvages, 1);
      assert.isFalse(providers.hetzner.servers.has(21), "the machine is deleted after the salvage");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        runtimeOf(machine, providers, hetznerAddress, { attemptConnections: earlierConnection }),
      ),
    );
  },
);

it.live.each(
  (["hetzner", "boat"] as const).flatMap((provider) => [
    { provider, status: 401, body: "JSON", errorPage: undefined } as const,
    { provider, status: 403, body: "JSON", errorPage: undefined } as const,
    // An access gateway before the API answers without the API's JSON.
    { provider, status: 401, body: "plain text", errorPage: "Unauthorized" } as const,
    { provider, status: 403, body: "HTML", errorPage: "<html>Forbidden</html>" } as const,
  ]),
)(
  "ends a reattachment at once when $provider refuses the token with $status and $body",
  ({ provider, status, errorPage }) => {
    const machine = fakeMachine();
    machine.state.localFiles.set("/keys/usine_boat.pub", "ssh-ed25519 AAAA test\n");
    const providers = fakeProviders();
    Object.assign(providers[provider], { token: "replaced", refusal: status, errorPage });
    const address = provider === "hetzner" ? hetznerAddress : boatAddress;
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const before = providers.calls.length;
      const refused = yield* executor
        .prepare(CheckoutRequest.make({ ...request, reattach: true }))
        .pipe(Effect.scoped, Effect.flip);
      assert(refused._tag === "WorkerCapabilityError", refused.message);
      assert.strictEqual(refused.capability, "provider");
      assert.include(refused.message, `status ${String(status)}`);
      assert.strictEqual(providers.calls.length - before, 1);
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, address)));
  },
);

/** What boxd answers to one `ListRegions`: its regions with their API endpoints, or an error. */
type Discovery = Readonly<Record<string, string>> | Code;

const servesFra: Discovery = { fra: "https://boxd.sh:9443" };

/**
 * Reattaches the Attempt on the boxd Worker of region `fra` through the real API client. boxd
 * answers each `ListRegions` with the next of `discoveries`, and refuses to list machines with
 * `listing`. Returns the failure and the calls that boxd got.
 */
const reattachOnBoxd = (discoveries: ReadonlyArray<Discovery>, listing: Code) => {
  const calls: Array<string> = [];
  const answers = [...discoveries];
  const transport = () =>
    createRouterTransport((router) => {
      router.service(BoxdService, {
        listRegions: () => {
          calls.push("listRegions");
          const answer = answers.shift() ?? assert.fail("an unexpected region discovery");
          if (Predicate.isNumber(answer)) throw new ConnectError("scripted", answer);
          return {
            regions: Object.entries(answer).map(([id, apiEndpoint]) => ({ id, apiEndpoint })),
            thisRegion: "",
          };
        },
        listVms: () => {
          calls.push("listVms");
          throw new ConnectError("scripted", listing);
        },
      });
    });
  const boxdClient: BoxdApiLayer = (token, cluster) => boxdApiLayer(token, cluster, transport);
  const providers = { ...fakeProviders(), boxdClient };
  return Effect.gen(function* () {
    const executor = yield* Executor;
    const retried = yield* Deferred.make<void>();
    const failing = yield* executor
      .prepare(CheckoutRequest.make({ ...request, reattach: true }), {
        limit: Option.none(),
        onRetry: () => Effect.asVoid(Deferred.succeed(retried, undefined)),
      })
      .pipe(Effect.scoped, Effect.flip, Effect.forkChild);
    yield* Deferred.await(retried).pipe(Effect.raceFirst(Fiber.await(failing)));
    yield* TestClock.adjust("1 second");
    const error = yield* Fiber.join(failing);
    return { error, calls };
  }).pipe(Effect.scoped, Effect.provide(runtimeOf(fakeMachine(), providers, boxdAddress)));
};

it.effect.each([
  { first: "lists other regions only", discovery: { nyc: "https://nyc.boxd.sh:9443" } },
  { first: "serves the region without TLS", discovery: { fra: "http://fra.boxd.test:9443" } },
  { first: "answers INVALID_ARGUMENT", discovery: Code.InvalidArgument },
  { first: "answers INTERNAL", discovery: Code.Internal },
  { first: "answers UNAVAILABLE", discovery: Code.Unavailable },
])("discovers the boxd region of a reattachment again when boxd first $first", ({ discovery }) =>
  Effect.gen(function* () {
    // The refused listing ends the reattachment once the region is found.
    const { error, calls } = yield* reattachOnBoxd([discovery, servesFra], Code.PermissionDenied);
    assert.deepStrictEqual(calls, ["listRegions", "listRegions", "listVms"]);
    assert.include(error.message, "boxd couldn't list machines: PERMISSION_DENIED");
  }),
);

it.effect.each([
  { refusal: "UNAUTHENTICATED", code: Code.Unauthenticated },
  { refusal: "PERMISSION_DENIED", code: Code.PermissionDenied },
])("ends a reattachment at once when boxd refuses the API key with $refusal", ({ code }) =>
  Effect.gen(function* () {
    const atDiscovery = yield* reattachOnBoxd([code], code);
    assert.deepStrictEqual(atDiscovery.calls, ["listRegions"]);
    const atListing = yield* reattachOnBoxd([servesFra], code);
    assert.deepStrictEqual(atListing.calls, ["listRegions", "listVms"]);
    for (const { error } of [atDiscovery, atListing]) {
      assert(error._tag === "WorkerCapabilityError", error.message);
      assert.strictEqual(error.capability, "provider");
    }
  }),
);

const addresses = { hetzner: hetznerAddress, boat: boatAddress, boxd: boxdAddress };

/** Creates the Attempt's machine in a process that then stops, and returns what is left of it. */
const createdEarlier = Effect.fnUntraced(function* (provider: keyof typeof addresses) {
  const machine = fakeMachine();
  machine.state.localFiles.set("/keys/usine_boat.pub", "ssh-ed25519 AAAA test\n");
  const providers = fakeProviders();
  yield* WorkerMachines.pipe(
    Effect.flatMap((machines) => machines.create(WORKER, MACHINE_RUN, request.attemptId, [])),
    Effect.scoped,
    Effect.provide(runtimeOf(machine, providers, addresses[provider])),
  );
  return { machine, providers };
});

/** Reattaches the Attempt without a limit until it fails or `onRetry` dies, and returns which. */
const reattachmentEnd = (onRetry: Effect.Effect<void> = Effect.die("tried again")) =>
  Executor.pipe(
    Effect.flatMap((executor) =>
      executor.prepare(CheckoutRequest.make({ ...request, reattach: true }), {
        limit: Option.none(),
        onRetry: () => onRetry,
      }),
    ),
    Effect.scoped,
    Effect.flip,
    Effect.map((error) => {
      if (error._tag === "CredentialUnavailableError") return error.message;
      if (Schema.is(AccessRefused)(error.cause)) return "refused";
      return Schema.is(CheckoutGone)(error.cause) ? error.cause.missing : error.message;
    }),
    Effect.catchDefect((defect) => Effect.succeed(String(defect))),
  );

const machineGone = `machine of attempt ${request.attemptId}`;

it.live.each(
  (["hetzner", "boat", "boxd"] as const).flatMap((provider) => [
    { provider, status: 401, code: "UNAUTHENTICATED", end: "refused" },
    { provider, status: 403, code: "PERMISSION_DENIED", end: "refused" },
    { provider, status: 404, code: "NOT_FOUND", end: "tried again" },
    { provider, status: 422, code: "INVALID_ARGUMENT", end: "tried again" },
    { provider, status: 503, code: "UNAVAILABLE", end: "tried again" },
  ]),
)(
  "when $provider lists the machine and answers its read with $status: $end",
  ({ provider, status, code, end }) =>
    Effect.gen(function* () {
      const { machine, providers } = yield* createdEarlier(provider);
      providers.hetzner.readFails = { status, code, message: "scripted" };
      providers.boat.readFails = { status, code, message: "scripted" };
      providers.boxd.readFails = Option.some(code);
      const ended = yield* reattachmentEnd().pipe(
        Effect.provide(runtimeOf(machine, providers, addresses[provider])),
      );
      assert.strictEqual(ended, end);
    }),
);

// A gateway before the API can answer 404 for a machine that still has the only copy of the
// Attempt's work. Counting that as a deletion lets the next sweep delete the machine unsalvaged.
it.live.each(
  (["hetzner", "boat"] as const).flatMap((provider) => [
    { provider, body: "the API's own error", errorPage: undefined },
    { provider, body: "no body", errorPage: "" },
    { provider, body: "a gateway's JSON", errorPage: '{"message":"upstream route not found"}' },
    { provider, body: "HTML", errorPage: "<html>Not Found</html>" },
  ]),
)(
  "keeps a machine that $provider lists but answers 404 for with $body, and salvages it later",
  ({ provider, errorPage }) =>
    Effect.gen(function* () {
      const { machine, providers } = yield* createdEarlier(provider);
      const listed = provider === "hetzner" ? providers.hetzner.servers : providers.boat.sandboxes;
      machine.state.cacheExists = true;
      machine.state.salvage = "dirty";
      providers[provider].readFails = { status: 404, code: "not_found", message: "scripted" };
      providers[provider].errorPage = errorPage;
      yield* Effect.gen(function* () {
        const executor = yield* Executor;
        const machines = yield* WorkerMachines;
        const hold = yield* machines.adopt(WORKER, request.attemptId);
        assert(Option.isSome(hold));
        const ended = yield* reattachmentEnd();
        assert.strictEqual(ended, "tried again");
        let salvages = 0;
        const recovery = executor.recover(
          attempt,
          {
            ...sink,
            salvage: () =>
              Effect.sync(() => {
                salvages += 1;
              }),
          },
          Effect.succeed(request.commitAuthor),
        );
        yield* recovery.pipe(Effect.flip);
        yield* machines.release(hold.value);
        yield* machines.sweep;
        assert.strictEqual(listed.size, 1, "the machine stays while its read answers 404");

        providers[provider].readFails = undefined;
        providers[provider].errorPage = undefined;
        const found = yield* recovery;
        assert.strictEqual(found, "found");
        assert.strictEqual(salvages, 1);
        yield* machines.sweep;
        assert.strictEqual(listed.size, 0, "the machine is deleted after the salvage");
      }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, addresses[provider])));
    }),
);

it.live.each(["hetzner", "boat", "boxd"] as const)(
  "ends a reattachment whose %s machine is deleted after a first try found it",
  (provider) =>
    Effect.gen(function* () {
      const { machine, providers } = yield* createdEarlier(provider);
      const existing = {
        hetzner: providers.hetzner.servers,
        boat: providers.boat.sandboxes,
        boxd: providers.boxd.machines,
      }[provider];
      machine.state.reachable = false;
      const ended = yield* reattachmentEnd(
        Effect.suspend(() => {
          if (existing.size === 0) return Effect.die("tried again without it");
          existing.clear();
          return Effect.void;
        }),
      ).pipe(Effect.provide(runtimeOf(machine, providers, addresses[provider])));
      assert.strictEqual(ended, machineGone);
      assert.strictEqual(existing.size, 0);
    }),
);

it.live("ends a reattachment whose sandbox ended, and keeps the sandbox from a sweep", () =>
  Effect.gen(function* () {
    const { machine, providers } = yield* createdEarlier("boat");
    for (const sandbox of providers.boat.sandboxes.values()) sandbox.state = "archived";
    yield* Effect.gen(function* () {
      const ended = yield* reattachmentEnd();
      assert.strictEqual(ended, `running machine of worker ${WORKER}`);
      yield* (yield* WorkerMachines).sweep;
      assert.strictEqual(providers.boat.sandboxes.size, 1);
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, boatAddress)));
  }),
);

it.live("adopts a machine without its provider, and waits for the machine within the limit", () =>
  Effect.gen(function* () {
    const { machine, providers } = yield* createdEarlier("hetzner");
    const { servers } = providers.hetzner;
    for (const server of servers.values())
      Object.assign(server, { status: "starting", startingReads: Infinity });
    yield* Effect.gen(function* () {
      const machines = yield* WorkerMachines;
      const before = providers.calls.length;
      const hold = yield* machines.adopt(WORKER, request.attemptId);
      assert(Option.isSome(hold));
      assert.lengthOf(providers.calls, before);
      yield* machines.sweep;
      assert.strictEqual(servers.size, 1, "a sweep keeps the adopted machine");
      providers.hetzner.unreachable = true;
      const executor = yield* Executor;
      const failure = yield* failureAtLimit((retry) =>
        executor.prepare(CheckoutRequest.make({ ...request, reattach: true }), {
          ...retry,
          onRetry: (error) => {
            providers.hetzner.unreachable = false;
            return retry.onRetry(error);
          },
        }),
      );
      assert.include(failure.message, "couldn't list the servers");
      const reads = providers.calls.slice(before).filter(({ path }) => path !== "/servers");
      assert.isAbove(reads.length, 1, "the second try waits for the machine to start");
      yield* machines.release(hold.value);
      yield* machines.sweep;
      assert.strictEqual(servers.size, 1, "the machine can have the checkout");
    }).pipe(
      Effect.scoped,
      Effect.provide([
        runtimeOf(machine, providers, hetznerAddress, {
          machinePollInterval: "3 seconds",
          machineReadyTimeout: "10 minutes",
        }),
        TestClock.layer(),
      ]),
    );
  }),
);

it.live("keeps the machine that a preparation finds while a sweep deletes another one", () =>
  Effect.gen(function* () {
    const { machine, providers } = yield* createdEarlier("hetzner");
    const { servers } = providers.hetzner;
    const [created] = servers.values();
    assert(created !== undefined);
    // The provider lists the orphan first.
    servers.clear();
    servers.set(20, { ...created, id: 20, labels: { ...created.labels, "usine-attempt": "gone" } });
    servers.set(created.id, created);
    const deleting = yield* Deferred.make<void>();
    const prepared = yield* Deferred.make<void>();
    providers.hetzner.beforeDelete = Deferred.succeed(deleting, undefined).pipe(
      Effect.andThen(Deferred.await(prepared)),
    );
    yield* Effect.gen(function* () {
      const machines = yield* WorkerMachines;
      yield* machines.adopt(WORKER, request.attemptId);
      const sweeping = yield* machines.sweep.pipe(Effect.forkChild);
      yield* Deferred.await(deleting);
      yield* failedReattachment;
      const [located] = yield* machines.machines;
      assert.deepStrictEqual(located?.id, Option.some(String(created.id)));
      yield* Deferred.succeed(prepared, undefined);
      yield* Fiber.join(sweeping);
      assert.deepStrictEqual([...servers.keys()], [created.id]);
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, hetznerAddress)));
  }),
);
