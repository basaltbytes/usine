// @module-tag timing
import { assert, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import type { AttemptRecovery } from "@usine/core/attempt/salvage";
import { WorkerRoot } from "@usine/core/worker";
import { DateTime, Effect, Option, Redacted } from "effect";
import type { CommandLine } from "effect/process";
import {
  type AttemptConnections,
  CheckoutRequest,
  Executor,
  ExecutorOperationError,
  WorkerMachines,
} from "../../../src/executor.ts";
import { attemptTag } from "../../../src/ssh/provisioner/model.ts";
import type { SshWorkerAddress } from "../../../src/ssh/model.ts";
import { SshWorkers } from "../../../src/ssh/ssh.ts";
import { ADDRESS, fakeMachine, INSTANCE, request, WORKER } from "../support.ts";
import {
  boatAddress,
  boxdAddress,
  hetznerAddress,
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
// recovery fails, and the machine keeps the checkout for the next process.
it.live("keeps the machine of an Attempt whose checkout the recovery can't inspect", () => {
  const machine = fakeMachine();
  machine.state.cacheExists = true;
  machine.state.testDisconnects = true;
  const providers = fakeProviders();
  return Effect.gen(function* () {
    const executor = yield* Executor;
    pinnedEarlier(machine, 21);
    retainEarlierServer(providers);
    let salvages = 0;
    const error = yield* executor
      .recover(
        attempt,
        {
          ...sink,
          salvage: () =>
            Effect.sync(() => {
              salvages += 1;
            }),
        },
        Effect.succeed(request.commitAuthor),
      )
      .pipe(Effect.flip);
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
    assert.isTrue(providers.hetzner.servers.has(21), "the machine stays for the next process");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      runtimeOf(machine, providers, hetznerAddress, { attemptConnections: earlierConnection }),
    ),
  );
});

for (const [provider, address, refuse, listings] of [
  [
    "hetzner",
    hetznerAddress,
    ({ hetzner }) => {
      hetzner.token = "replaced";
    },
    ({ calls }) => calls.length,
  ],
  [
    "boat",
    boatAddress,
    ({ boat }) => {
      boat.token = "replaced";
    },
    ({ calls }) => calls.length,
  ],
  [
    "boxd",
    boxdAddress,
    ({ boxd }) => {
      boxd.keyRefused = true;
    },
    ({ boxd }) => boxd.refusedCalls,
  ],
] satisfies ReadonlyArray<
  readonly [
    string,
    SshWorkerAddress,
    (providers: ReturnType<typeof fakeProviders>) => void,
    (providers: ReturnType<typeof fakeProviders>) => number,
  ]
>)
  it.live(`ends a reattachment at once when ${provider} refuses the token`, () => {
    const machine = fakeMachine();
    machine.state.localFiles.set("/keys/usine_boat.pub", "ssh-ed25519 AAAA test\n");
    const providers = fakeProviders();
    refuse(providers);
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const before = listings(providers);
      const refused = yield* executor
        .prepare(CheckoutRequest.make({ ...request, reattach: true }))
        .pipe(Effect.scoped, Effect.flip);
      assert(refused._tag === "WorkerCapabilityError", refused.message);
      assert.strictEqual(refused.capability, "provider");
      assert.strictEqual(listings(providers) - before, 1);
    }).pipe(Effect.scoped, Effect.provide(runtimeOf(machine, providers, address)));
  });
