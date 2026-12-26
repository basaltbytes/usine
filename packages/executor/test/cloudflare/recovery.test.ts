// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import type { AttemptSalvage } from "@usine/core/attempt/salvage";
import { InfraFailure } from "@usine/core/attempt/failure";
import {
  completes,
  type StubParent,
  StubStorage,
  stubAttemptRuntime,
} from "@usine/durable/testing";
import { Deferred, Effect, Exit, Fiber, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { CheckoutRequest, Executor } from "../../src/executor.ts";
import { failureAtLimit, reattaching } from "../checkout/support.ts";
import { keptCheckoutRecovery } from "../../src/provision.ts";
import { capturedLogs, COMMIT_AUTHOR, fails, mintingProvider } from "../ssh/support.ts";
import { ACCESS_CLIENT_SECRET, type FakeWorkerState, fakeWorker } from "./fake-worker.ts";
import {
  ANTHROPIC,
  executor,
  refusingCancel,
  request,
  SANDBOX,
  SANDBOX_TEST_TIMEOUT,
  sink,
  unreachableGitHub,
  WORKTREE,
} from "./support.ts";

describe("cloudflare Worker recovery", { timeout: SANDBOX_TEST_TIMEOUT }, () => {
  it.live("destroys a kept sandbox that stopped when a cancel confirms its parent's stop", () =>
    Effect.gen(function* () {
      const worker = yield* fakeWorker;
      const storage = new StubStorage();
      const refusing = yield* Ref.make(true);
      const runtime = refusingCancel(refusing, stubAttemptRuntime(storage, fails));
      yield* Effect.gen(function* () {
        const cloudflare = yield* Executor;
        const prepared = yield* cloudflare.prepare(request);
        const failure = yield* prepared.launch(sink).pipe(Effect.flip);
        assert.strictEqual(failure.message, "The parent stopped");
        const kept = worker.state.sandboxes.get(SANDBOX);
        assert(kept !== undefined, "the checkout stays while its parent may run");
        assert.isTrue(kept.held);
        assert.notInclude(worker.state.requests, `DELETE /v1/sandboxes/${SANDBOX}`);
        // The container stops, so the sandbox shell can't reach it.
        kept.running = false;
        yield* Ref.set(refusing, false);
        yield* cloudflare.cancel(request.attemptId, "cancel");
        assert.include(worker.state.requests, `DELETE /v1/sandboxes/${SANDBOX}`);
        assert.isFalse(worker.state.sandboxes.has(SANDBOX));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          executor(
            worker,
            mintingProvider(),
            fails,
            storage,
            [ANTHROPIC],
            ACCESS_CLIENT_SECRET,
            runtime,
          ),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.live(
    "keeps a running kept sandbox whose shell can't reach it when a cancel confirms the stop",
    () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        const storage = new StubStorage();
        const refusing = yield* Ref.make(true);
        const runtime = refusingCancel(refusing, stubAttemptRuntime(storage, fails));
        yield* Effect.gen(function* () {
          const cloudflare = yield* Executor;
          const prepared = yield* cloudflare.prepare(request);
          yield* prepared.launch(sink).pipe(Effect.flip);
          const kept = worker.state.sandboxes.get(SANDBOX);
          assert(kept !== undefined, "the checkout stays while its parent may run");
          assert.isTrue(kept.held);
          // The sandbox still runs, but its exec connection drops, so the shell exits 255.
          worker.state.respond = (_sandbox, words) =>
            words[0] === "test" ? Option.some({ stdout: "", exitCode: 255 }) : Option.none();
          yield* Ref.set(refusing, false);
          yield* cloudflare.cancel(request.attemptId, "cancel");
          assert.isTrue(kept.running);
          assert.isTrue(kept.held);
          assert.isTrue(kept.paths.has(WORKTREE));
          assert.notInclude(worker.state.requests, `DELETE /v1/sandboxes/${SANDBOX}`);
          assert.isTrue(worker.state.sandboxes.has(SANDBOX));
        }).pipe(
          Effect.scoped,
          Effect.provide(
            executor(
              worker,
              mintingProvider(),
              fails,
              storage,
              [ANTHROPIC],
              ACCESS_CLIENT_SECRET,
              runtime,
            ),
          ),
        );
      }).pipe(Effect.scoped),
  );

  describe("recovery after a crash", () => {
    /** Starts `request`'s Attempt in a process that stops while its parent runs, which keeps the sandbox. */
    const crashMidAttempt = (worker: { readonly url: URL }, storage: StubStorage) =>
      Effect.gen(function* () {
        const working = yield* Deferred.make<void>();
        const blocks: StubParent = () =>
          Deferred.succeed(working, undefined).pipe(Effect.andThen(Effect.never));
        yield* Effect.gen(function* () {
          const cloudflare = yield* Executor;
          const prepared = yield* cloudflare.prepare(request);
          const running = yield* Effect.forkChild(prepared.launch(sink));
          yield* Deferred.await(working);
          yield* Fiber.interrupt(running);
        }).pipe(
          Effect.scoped,
          Effect.provide(executor(worker, mintingProvider(), blocks, storage)),
        );
      });

    /** Makes the checkout dirty, and makes the remote reject the salvage push. */
    const rejectSalvage = (state: { respond: FakeWorkerState["respond"] }) => {
      let committed = false;
      state.respond = (_sandbox, words) => {
        if (words[0] !== "git") return Option.none();
        if (words.includes("status"))
          return Option.some({ stdout: " M src/index.ts\n", exitCode: 0 });
        if (words.includes("diff")) return Option.some({ stdout: "src/index.ts\0", exitCode: 0 });
        if (words.includes("push"))
          return Option.some({
            stdout: "",
            stderr: " ! [remote rejected] pre-receive hook declined\n",
            exitCode: 1,
          });
        if (words.includes("commit")) committed = true;
        return committed && words.includes("HEAD")
          ? Option.some({ stdout: `${"c".repeat(40)}\n`, exitCode: 0 })
          : Option.none();
      };
    };

    it.live("ends a reattachment at once when the Worker refuses the credential grant", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        const storage = new StubStorage();
        yield* crashMidAttempt(worker, storage);
        worker.state.refuseGrant = true;
        const refused = yield* Executor.pipe(
          Effect.flatMap((cloudflare) =>
            cloudflare.prepare(reattaching(request), {
              limit: Option.none(),
              onRetry: (error) => Effect.die(new Error(`tried again after: ${error.message}`)),
            }),
          ),
          Effect.flip,
          Effect.scoped,
          Effect.provide(executor(worker, mintingProvider(), completes, storage)),
        );
        assert(refused._tag === "WorkerCapabilityError", refused.message);
        assert.strictEqual(refused.capability, "credentials");
        assert.include(refused.message, "the Worker refused the Access service token");
      }).pipe(Effect.scoped),
    );

    it.live("holds the sandbox whose salvage the remote rejects", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        const storage = new StubStorage();
        yield* crashMidAttempt(worker, storage);
        rejectSalvage(worker.state);
        const before = worker.state.requests.length;
        const salvages: Array<AttemptSalvage> = [];
        const recovered = yield* Executor.pipe(
          Effect.flatMap((cloudflare) =>
            cloudflare.recover(
              keptCheckoutRecovery(request),
              { ...sink, salvage: (salvage) => Effect.sync(() => void salvages.push(salvage)) },
              Effect.succeed(COMMIT_AUTHOR),
            ),
          ),
          Effect.scoped,
          Effect.provide(executor(worker, mintingProvider(), completes, storage)),
        );
        assert.strictEqual(recovered, "found");
        assert.deepStrictEqual(
          salvages.map(({ _tag }) => _tag),
          ["Retained"],
        );
        const kept = worker.state.sandboxes.get(SANDBOX);
        assert(kept !== undefined, "the sandbox holds the only copy of the Attempt's work");
        assert.isTrue(kept.paths.has(WORKTREE));
        const requests = worker.state.requests.slice(before);
        assert.include(requests, `POST /v1/sandboxes/${SANDBOX}/hold`);
        assert.notInclude(requests, `DELETE /v1/sandboxes/${SANDBOX}`);
      }).pipe(Effect.scoped),
    );

    it.live("leaves the sandbox for the next recovery when this one fails", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        const storage = new StubStorage();
        yield* crashMidAttempt(worker, storage);
        rejectSalvage(worker.state);
        const before = worker.state.requests.length;
        const exit = yield* Executor.pipe(
          Effect.flatMap((cloudflare) =>
            cloudflare.recover(
              keptCheckoutRecovery(request),
              {
                ...sink,
                salvage: () =>
                  Effect.fail(
                    InfraFailure.make({ message: "Can't record the salvage", cause: "offline" }),
                  ),
              },
              Effect.succeed(COMMIT_AUTHOR),
            ),
          ),
          Effect.scoped,
          Effect.exit,
          Effect.provide(executor(worker, mintingProvider(), completes, storage)),
        );
        assert.isTrue(Exit.isFailure(exit));
        const kept = worker.state.sandboxes.get(SANDBOX);
        assert(kept !== undefined, "the sandbox stays for the next recovery");
        assert.isTrue(kept.paths.has(WORKTREE));
        const requests = worker.state.requests.slice(before);
        assert.notInclude(requests, `DELETE /v1/sandboxes/${SANDBOX}`);
        assert.notInclude(requests, `POST /v1/sandboxes/${SANDBOX}/hold`);
      }).pipe(Effect.scoped),
    );

    it.live("logs a sandbox that it can't destroy and still recovers the Attempt", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        const storage = new StubStorage();
        yield* crashMidAttempt(worker, storage);
        worker.state.failDelete = true;
        const logs = capturedLogs();
        const recovered = yield* Executor.pipe(
          Effect.flatMap((cloudflare) =>
            cloudflare.recover(keptCheckoutRecovery(request), sink, Effect.succeed(COMMIT_AUTHOR)),
          ),
          Effect.scoped,
          Effect.provide(
            executor(worker, mintingProvider(), completes, storage).pipe(
              Layer.provideMerge(logs.layer),
            ),
          ),
        );
        assert.strictEqual(recovered, "found");
        assert.include(worker.state.requests, `DELETE /v1/sandboxes/${SANDBOX}`);
        assert.isTrue(worker.state.sandboxes.has(SANDBOX));
        assert.lengthOf(
          logs.lines.filter((line) =>
            line.includes("Could not destroy the Attempt's sandbox; the next start reconciles it"),
          ),
          1,
        );
      }).pipe(Effect.scoped),
    );
  });

  it.live(
    "keeps the sandbox when reattachment cannot be prepared, then removes its clean checkout after recovery",
    () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        const storage = new StubStorage();
        const working = yield* Deferred.make<void>();
        const blocks: StubParent = () =>
          Deferred.succeed(working, undefined).pipe(Effect.andThen(Effect.never));
        yield* Effect.gen(function* () {
          const cloudflare = yield* Executor;
          const prepared = yield* cloudflare.prepare(request);
          const running = yield* Effect.forkChild(prepared.launch(sink));
          yield* Deferred.await(working);
          yield* Fiber.interrupt(running);
        }).pipe(
          Effect.scoped,
          Effect.provide(executor(worker, mintingProvider(), blocks, storage)),
        );

        // After the restart, GitHub doesn't answer when the reattachment asks for a token.
        const refused = yield* Executor.pipe(
          Effect.flatMap((cloudflare) =>
            failureAtLimit((retry) => cloudflare.prepare(reattaching(request), retry)),
          ),
          Effect.scoped,
          Effect.provide(
            Layer.merge(executor(worker, unreachableGitHub, completes, storage), TestClock.layer()),
          ),
        );
        assert.strictEqual(refused._tag, "CredentialUnavailableError");
        const kept = worker.state.sandboxes.get(SANDBOX);
        assert(kept !== undefined, "the sandbox and its checkout stay");
        assert.isTrue(kept.held);
        assert.isTrue(kept.paths.has(WORKTREE));
        assert.notInclude(worker.state.requests, `DELETE /v1/sandboxes/${SANDBOX}`);

        const salvages: Array<AttemptSalvage> = [];
        yield* Executor.pipe(
          Effect.flatMap((cloudflare) =>
            cloudflare.recover(
              keptCheckoutRecovery(request),
              { ...sink, salvage: (salvage) => Effect.sync(() => void salvages.push(salvage)) },
              Effect.succeed(COMMIT_AUTHOR),
            ),
          ),
          Effect.scoped,
          Effect.provide(executor(worker, mintingProvider(), completes, storage)),
        );
        assert.isEmpty(salvages);
        assert.isFalse(
          kept.commands.some(
            (line) => line.includes("'push'") && line.includes(request.salvageRef),
          ),
        );
        assert.isFalse(worker.state.sandboxes.has(SANDBOX));
      }).pipe(Effect.scoped),
  );

  it.live("asks a Worker that refuses the Access service token only once", () =>
    Effect.gen(function* () {
      const worker = yield* fakeWorker;
      const refused = yield* Executor.pipe(
        Effect.flatMap((cloudflare) =>
          cloudflare.prepare(CheckoutRequest.make({ ...request, reattach: true })),
        ),
        Effect.flip,
        Effect.scoped,
        Effect.provide(
          executor(worker, mintingProvider(), completes, new StubStorage(), [ANTHROPIC], "revoked"),
        ),
      );
      assert(refused._tag === "WorkerCapabilityError");
      assert.strictEqual(refused.capability, "credentials");
      assert.include(refused.message, "the Worker refused the Access service token");
      assert.lengthOf(
        worker.state.requests.filter((line) => line === `GET /v1/sandboxes/${SANDBOX}`),
        1,
      );
    }).pipe(Effect.scoped),
  );

  it.live("asks a Worker that fails again, and ends the reattachment once it has no sandbox", () =>
    Effect.gen(function* () {
      const worker = yield* fakeWorker;
      worker.state.failReads = 1;
      const gone = yield* Executor.pipe(
        Effect.flatMap((cloudflare) =>
          cloudflare.prepare(CheckoutRequest.make({ ...request, reattach: true })),
        ),
        Effect.flip,
        Effect.scoped,
        Effect.provide(executor(worker, mintingProvider(), completes, new StubStorage())),
      );
      assert.include(gone.message, "so its checkout is gone");
      assert.lengthOf(
        worker.state.requests.filter((line) => line === `GET /v1/sandboxes/${SANDBOX}`),
        2,
      );
    }).pipe(Effect.scoped),
  );
});
