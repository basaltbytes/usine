// @module-tag timing
import { jsonKey } from "@usine/core/json-key";
import { assert, describe, it } from "@effect/vitest";
import { RemoteShell } from "@usine/agents/child-host";
import type { AttemptRequest } from "@usine/durable/attempt-runtime";
import {
  completes,
  type StubParent,
  StubStorage,
  stubAttemptRuntime,
} from "@usine/durable/testing";
import { Deferred, Effect, Exit, Fiber, Option, Ref, Schema } from "effect";
import { SHELL_ENVIRONMENT } from "../../src/cloudflare/shell/environment.ts";
import { CheckoutRequest, Executor } from "../../src/executor.ts";
import { keptCheckoutRecovery } from "../../src/provision.ts";
import { COMMIT_AUTHOR, mintingProvider, TOKEN_PREFIX } from "../ssh/support.ts";
import { ACCESS_CLIENT_SECRET, type FakeSandbox, fakeWorker } from "./fake-worker.ts";
import {
  ANTHROPIC,
  echoingParent,
  executor,
  OWNER,
  refusingCancel,
  request,
  SANDBOX,
  SANDBOX_TEST_TIMEOUT,
  sink,
  WORKER,
  WORKTREE,
} from "./support.ts";

describe("cloudflare Worker", { timeout: SANDBOX_TEST_TIMEOUT }, () => {
  it.live(
    "runs an Attempt in its own sandbox, with credentials only in the Worker, then destroys it",
    () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        const credentials = mintingProvider();
        const output: Array<string> = [];
        const seen: Array<AttemptRequest> = [];
        const sandboxes: Array<FakeSandbox> = [];
        yield* Effect.gen(function* () {
          const cloudflare = yield* Executor;
          assert.strictEqual(cloudflare.kind, "cloudflare");
          yield* cloudflare.preflight(WORKER, [request.agent.brain], 2);
          assert.strictEqual(worker.state.sandboxes.size, 0, "the preflight leaves no sandbox");
          const prepared = yield* cloudflare.prepare(request);
          assert.strictEqual(prepared.workspace.worktree, WORKTREE);
          const sandbox = worker.state.sandboxes.get(SANDBOX);
          assert(sandbox !== undefined);
          sandboxes.push(sandbox);
          // The sandbox starts without credentials; the token comes after the harness check.
          assert.deepStrictEqual(sandbox.github, [null, `${TOKEN_PREFIX}1`]);
          // The token is for a Cloudflare Worker, which a personal identity's token never reaches.
          assert.deepStrictEqual(credentials.workers, [{ name: WORKER, kind: "cloudflare" }]);
          yield* prepared.launch(sink);
          assert.deepStrictEqual(output, ["hello from the parent"]);
          assert.strictEqual(sandbox.stops, 1);
          assert.isTrue(
            sandbox.commands.some(
              (line) =>
                line.includes("'clone'") && line.includes("'https://code.example/acme/demo.git'"),
            ),
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            executor(worker, credentials, echoingParent("hello from the parent", output, seen)),
          ),
        );

        assert.deepStrictEqual(
          worker.state.requests.filter((line) => line.startsWith("DELETE")),
          [
            // Before the preflight creates its sandbox, and after its checks.
            `DELETE /v1/sandboxes/${OWNER}.preflight`,
            `DELETE /v1/sandboxes/${OWNER}.preflight`,
            `DELETE /v1/sandboxes/${SANDBOX}`,
          ],
        );
        assert.strictEqual(worker.state.sandboxes.size, 0);
        // The credentials are revoked before the destroy, so a sandbox whose destroy fails holds none.
        const [sandbox] = sandboxes;
        assert.deepStrictEqual(sandbox?.github, [null, `${TOKEN_PREFIX}1`, null]);
        assert.isBelow(
          worker.state.requests.lastIndexOf(`PUT /v1/sandboxes/${SANDBOX}/credentials`),
          worker.state.requests.indexOf(`DELETE /v1/sandboxes/${SANDBOX}`),
        );
        const [given] = seen;
        assert(given !== undefined && Schema.is(RemoteShell)(given.host));
        assert.strictEqual(given.host.destination, SANDBOX);
        assert.strictEqual(
          given.host.sshEnvironment[SHELL_ENVIRONMENT.accessClientSecret],
          ACCESS_CLIENT_SECRET,
        );
        assert.strictEqual(
          given.environment["ANTHROPIC_BASE_URL"],
          "http://anthropic.usine.internal",
        );
        assert.strictEqual(
          given.environment["SSL_CERT_FILE"],
          "/etc/cloudflare/certs/cloudflare-containers-ca.crt",
        );
        const currentGatewayCredential = yield* given.gatewayCredential;
        assert.isTrue(Option.contains(currentGatewayCredential, "api-key"));
        const json1 = jsonKey(given.environment);
        assert.notInclude(json1, TOKEN_PREFIX);
        const json2 = jsonKey(given.environment);
        assert.notInclude(json2, "sk-ant-test-key");
        const json3 = jsonKey([...worker.state.sandboxes.values()]);
        assert.notInclude(json3, "sk-ant");
      }).pipe(Effect.scoped),
  );

  it.live("stops a canceled Attempt's commands and destroys its sandbox", () =>
    Effect.gen(function* () {
      const worker = yield* fakeWorker;
      const working = yield* Deferred.make<void>();
      const parent: StubParent = () =>
        Deferred.succeed(working, undefined).pipe(Effect.andThen(Effect.never));
      yield* Effect.gen(function* () {
        const cloudflare = yield* Executor;
        const prepared = yield* cloudflare.prepare(request);
        const running = yield* Effect.forkChild(prepared.launch(sink));
        yield* Deferred.await(working);
        yield* cloudflare.cancel(request.attemptId, "cancel");
        const exit = yield* Fiber.await(running);
        assert.isTrue(Exit.isFailure(exit));
      }).pipe(Effect.scoped, Effect.provide(executor(worker, mintingProvider(), parent)));

      assert.isFalse(worker.state.sandboxes.has(SANDBOX));
      const stopsBeforeDelete = worker.state.requests.indexOf(`POST /v1/sandboxes/${SANDBOX}/stop`);
      assert.isTrue(stopsBeforeDelete >= 0);
      assert.isTrue(
        stopsBeforeDelete < worker.state.requests.indexOf(`DELETE /v1/sandboxes/${SANDBOX}`),
      );
    }).pipe(Effect.scoped),
  );

  it.live(
    "keeps the sandbox for a reattachment, revokes its token, and reattaches after a restart",
    () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        const storage = new StubStorage();
        const credentials = mintingProvider();
        const working = yield* Deferred.make<void>();
        const blocks: StubParent = () =>
          Deferred.succeed(working, undefined).pipe(Effect.andThen(Effect.never));
        yield* Effect.gen(function* () {
          const cloudflare = yield* Executor;
          const prepared = yield* cloudflare.prepare(request);
          const running = yield* Effect.forkChild(prepared.launch(sink));
          yield* Deferred.await(working);
          // The orchestrator stops: the launch is interrupted without a stop.
          yield* Fiber.interrupt(running);
        }).pipe(Effect.scoped, Effect.provide(executor(worker, credentials, blocks, storage)));

        const kept = worker.state.sandboxes.get(SANDBOX);
        assert(kept !== undefined);
        assert.deepStrictEqual(kept.github, [null, `${TOKEN_PREFIX}1`, null]);
        // The revocation also removes the provider keys, and the hold keeps the checkout.
        assert.deepStrictEqual(kept.providers, [[], ["anthropic"], []]);
        assert.isTrue(kept.held);
        const createsBefore = worker.state.requests.filter(
          (line) => line === `PUT /v1/sandboxes/${SANDBOX}`,
        ).length;

        yield* Effect.gen(function* () {
          const cloudflare = yield* Executor;
          const live = yield* cloudflare.isLive(request.attemptId);
          assert.isTrue(live);
          const prepared = yield* cloudflare.prepare(
            CheckoutRequest.make({ ...request, reattach: true }),
          );
          yield* prepared.launch(sink);
        }).pipe(Effect.scoped, Effect.provide(executor(worker, credentials, completes, storage)));

        assert.strictEqual(
          worker.state.requests.filter((line) => line === `PUT /v1/sandboxes/${SANDBOX}`).length,
          createsBefore,
        );
        assert.deepStrictEqual(kept.github.slice(0, 4), [
          null,
          `${TOKEN_PREFIX}1`,
          null,
          `${TOKEN_PREFIX}2`,
        ]);
        // Each change is issued after the one before, through the restart, so the Worker never
        // takes a delayed renewal over the revocation that followed it.
        assert.isTrue(
          kept.issued.every(
            (issued, index) => index === 0 || issued > (kept.issued[index - 1] ?? ""),
          ),
          kept.issued.join(", "),
        );
        assert.isTrue(
          kept.stops >= 2,
          "reattachment stops the commands left from before the restart",
        );
        assert.isFalse(worker.state.sandboxes.has(SANDBOX));
      }).pipe(Effect.scoped),
  );

  it.live("keeps a sandbox when its prepared reattachment cannot stop the parent", () =>
    Effect.gen(function* () {
      const worker = yield* fakeWorker;
      const storage = new StubStorage();
      const credentials = mintingProvider();
      const checkout = CheckoutRequest.make({ ...request, permissions: "write" });
      const working = yield* Deferred.make<void>();
      const blocks: StubParent = () =>
        Deferred.succeed(working, undefined).pipe(Effect.andThen(Effect.never));
      yield* Effect.gen(function* () {
        const cloudflare = yield* Executor;
        const prepared = yield* cloudflare.prepare(checkout);
        const running = yield* Effect.forkChild(prepared.launch(sink));
        yield* Deferred.await(working);
        yield* Fiber.interrupt(running);
      }).pipe(Effect.scoped, Effect.provide(executor(worker, credentials, blocks, storage)));

      const refusing = yield* Ref.make(true);
      const runtime = refusingCancel(refusing, stubAttemptRuntime(storage));
      const restarted = executor(
        worker,
        credentials,
        completes,
        storage,
        [ANTHROPIC],
        ACCESS_CLIENT_SECRET,
        runtime,
      );
      yield* Executor.pipe(
        Effect.flatMap((cloudflare) =>
          cloudflare.prepare(CheckoutRequest.make({ ...checkout, reattach: true })),
        ),
        Effect.scoped,
        Effect.provide(restarted),
      );

      const kept = worker.state.sandboxes.get(SANDBOX);
      assert(kept !== undefined, "a failed parent stop must preserve the sandbox");
      assert.isTrue(kept.held);
      assert.isTrue(kept.paths.has(WORKTREE));
      assert.deepStrictEqual(kept.github, [
        null,
        `${TOKEN_PREFIX}1`,
        null,
        `${TOKEN_PREFIX}2`,
        null,
      ]);
      assert.deepStrictEqual(kept.providers, [[], ["anthropic"], [], ["anthropic"], []]);
      assert.notInclude(worker.state.requests, `DELETE /v1/sandboxes/${SANDBOX}`);
      assert.isFalse(kept.commands.some((line) => line.includes("'push'")));

      yield* Ref.set(refusing, false);
      yield* Executor.pipe(
        Effect.flatMap((cloudflare) =>
          cloudflare.recover(keptCheckoutRecovery(checkout), sink, Effect.succeed(COMMIT_AUTHOR)),
        ),
        Effect.scoped,
        Effect.provide(restarted),
      );
      assert.isFalse(worker.state.sandboxes.has(SANDBOX));
    }).pipe(Effect.scoped),
  );
});
