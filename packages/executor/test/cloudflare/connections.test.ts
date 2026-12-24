// @module-tag timing
import type { CloudflareWorkerAddress } from "../../src/cloudflare/model.ts";
import type { AttemptId } from "@usine/core/attempt";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { codexConfigArgs } from "@usine/agents/codex";
import { unsupportedCodexVersion } from "@usine/agents/preflight";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessModels } from "@usine/core/agent/capability";
import type { ModelProviderId } from "@usine/core/agent/provider";
import type { AttemptSalvage } from "@usine/core/attempt/salvage";
import { CloudflareImageName, WorkerName } from "@usine/core/worker";
import {
  completes,
  type StubParent,
  StubStorage,
  stubAttemptRuntime,
} from "@usine/durable/testing";
import { Deferred, Effect, Exit, Fiber, Option, Redacted, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { CloudflareWorkers } from "../../src/cloudflare/cloudflare.ts";
import { SHELL_ENVIRONMENT } from "../../src/cloudflare/shell/environment.ts";
import { CheckoutRequest, Executor, WorkerCapabilityError } from "../../src/executor.ts";
import { keptCheckoutRecovery } from "../../src/provision.ts";
import { COMMIT_AUTHOR, mintingProvider, TOKEN_PREFIX } from "../ssh/support.ts";
import {
  ACCESS_CLIENT_ID,
  ACCESS_CLIENT_SECRET,
  type FakeSandbox,
  fakeWorker,
} from "./fake-worker.ts";
import {
  ANTHROPIC,
  brain,
  executor,
  OPENAI,
  OWNER,
  request,
  runningSandbox,
  SANDBOX,
  SANDBOX_TEST_TIMEOUT,
  SHELL_ARGS,
  sink,
  WORKER,
} from "./support.ts";

describe(
  "cloudflare Worker drain, orphans, and preflight",
  { timeout: SANDBOX_TEST_TIMEOUT },
  () => {
    it.live(
      "drains an Attempt whose sandbox the platform stops: salvages, destroys it, and fails retryably",
      () =>
        Effect.gen(function* () {
          const worker = yield* fakeWorker;
          // A dirty checkout, whose salvage commit moves HEAD.
          let committed = false;
          worker.state.respond = (_sandbox, words) => {
            if (words[0] !== "git") return Option.none();
            if (words.includes("status"))
              return Option.some({ stdout: " M src/index.ts\n", exitCode: 0 });
            if (words.includes("diff"))
              return Option.some({ stdout: "src/index.ts\0", exitCode: 0 });
            if (words.includes("commit")) committed = true;
            return committed && words.includes("HEAD")
              ? Option.some({ stdout: `${"c".repeat(40)}\n`, exitCode: 0 })
              : Option.none();
          };
          const working = yield* Deferred.make<void>();
          const parent: StubParent = () =>
            Deferred.succeed(working, undefined).pipe(Effect.andThen(Effect.never));
          let pushes: ReadonlyArray<string> = [];
          const exit = yield* Effect.gen(function* () {
            const cloudflare = yield* Executor;
            const prepared = yield* cloudflare.prepare(request);
            const running = yield* Effect.forkChild(prepared.launch(sink));
            yield* Deferred.await(working);
            const sandbox = worker.state.sandboxes.get(SANDBOX);
            assert(sandbox !== undefined);
            sandbox.draining = true;
            const launched = yield* Fiber.await(running);
            pushes = sandbox.commands.filter((line) => line.includes("'push'"));
            return launched;
          }).pipe(Effect.scoped, Effect.provide(executor(worker, mintingProvider(), parent)));

          assert.isTrue(Exit.isFailure(exit));
          const failure = Exit.findErrorOption(exit);
          assert(Option.isSome(failure) && failure.value._tag === "InfraFailure");
          assert.include(failure.value.message, "Cloudflare is stopping the attempt's sandbox");
          assert.isTrue(
            pushes.some((line) => line.includes(request.salvageRef)),
            "the release pushes the salvage before the platform stops the container",
          );
          assert.isFalse(worker.state.sandboxes.has(SANDBOX));
        }).pipe(Effect.scoped),
    );

    it.live("destroys its orphan sandboxes without a checkout and keeps those that hold one", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        const stopped = { ...runningSandbox(`${OWNER}.stopped`, "old/execute/1"), running: false };
        const empty = runningSandbox(`${OWNER}.preflight`, "preflight");
        const holding = runningSandbox(`${OWNER}.crashed`, "crashed/execute/1", [
          "/home/usine/workspace/attempts",
          "/home/usine/workspace/attempts/crashed_execute_1",
        ]);
        // A sandbox of another instance's Worker with the same name.
        const foreign = {
          ...runningSandbox(`github-app-2.${WORKER}.other`, "other/execute/1"),
          owner: `github-app-2.${WORKER}`,
        };
        for (const sandbox of [stopped, empty, holding, foreign])
          worker.state.sandboxes.set(sandbox.name, sandbox);
        yield* Effect.gen(function* () {
          const cloudflare = yield* Executor;
          const prepared = yield* cloudflare.prepare(request);
          yield* prepared.launch(sink);
        }).pipe(Effect.scoped, Effect.provide(executor(worker, mintingProvider())));

        assert.deepStrictEqual([...worker.state.sandboxes.keys()].sort(), [
          `${OWNER}.crashed`,
          `github-app-2.${WORKER}.other`,
        ]);
      }).pipe(Effect.scoped),
    );

    it.live("refuses brains the sandbox can't run before creating a sandbox", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        yield* Effect.gen(function* () {
          const cloudflare = yield* Executor;
          const codex = yield* cloudflare
            .prepare(CheckoutRequest.make({ ...request, agent: brain(Harness.make("codex")) }))
            .pipe(Effect.flip);
          const pi = yield* cloudflare
            .preflight(WORKER, [brain(Harness.make("pi")).brain], 1)
            .pipe(Effect.flip);
          assert(Schema.is(WorkerCapabilityError)(codex) && Schema.is(WorkerCapabilityError)(pi));
          assert.strictEqual(codex.capability, "harness-login");
          assert.include(codex.message, "openai");
          assert.strictEqual(pi.capability, "toolchain");
        }).pipe(Effect.scoped, Effect.provide(executor(worker, mintingProvider())));

        assert.strictEqual(worker.state.sandboxes.size, 0);
      }).pipe(Effect.scoped),
    );

    it.live("checks the assigned harness in each new sandbox before it grants credentials", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        const credentials = mintingProvider();
        const codex = CheckoutRequest.make({ ...request, agent: brain(Harness.make("codex")) });
        const probes: Array<{ sandbox: string; words: ReadonlyArray<string> }> = [];
        worker.state.respond = (sandbox, words) => {
          if (words[0] === "codex" && words.includes("--version"))
            probes.push({ sandbox: sandbox.name, words });
          return Option.none();
        };
        const refused = yield* Effect.gen(function* () {
          const cloudflare = yield* Executor;
          yield* cloudflare.preflight(WORKER, [codex.agent.brain], 1);
          // The Worker's image is redeployed under the same name, with a Codex usine doesn't support.
          worker.state.respond = (sandbox, words) => {
            if (words[0] !== "codex") return Option.none();
            probes.push({ sandbox: sandbox.name, words });
            return Option.some({ stdout: "codex-cli 0.150.0\n", exitCode: 0 });
          };
          return yield* cloudflare.prepare(codex).pipe(Effect.flip);
        }).pipe(
          Effect.scoped,
          Effect.provide(executor(worker, credentials, completes, new StubStorage(), [OPENAI])),
        );

        const matchesRefused = Schema.is(WorkerCapabilityError)(refused);
        assert(matchesRefused);
        assert.strictEqual(refused.capability, "toolchain");
        const unsupported = unsupportedCodexVersion("codex-cli 0.150.0");
        assert(Option.isSome(unsupported));
        assert.strictEqual(refused.message, unsupported.value.message);
        assert.deepStrictEqual(refused.cause, unsupported.value);
        assert.deepStrictEqual(probes, [
          { sandbox: `${OWNER}.preflight`, words: ["codex", ...codexConfigArgs, "--version"] },
          { sandbox: SANDBOX, words: ["codex", ...codexConfigArgs, "--version"] },
        ]);
        assert.deepStrictEqual(credentials.minted, []);
        assert.deepStrictEqual(
          worker.state.requests.filter((line) => line.startsWith(`PUT /v1/sandboxes/${SANDBOX}`)),
          [`PUT /v1/sandboxes/${SANDBOX}`],
        );
        assert.isFalse(worker.state.sandboxes.has(SANDBOX));
      }).pipe(Effect.scoped),
    );

    it.live("lists the models of a harness with only its provider's key, after its checks", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        worker.state.models = { codex: ["gpt-5.6-sol"], claude: ["opus"] };
        const credentials = mintingProvider();
        const sandboxes = new Set<FakeSandbox>();
        const checked: Array<ReadonlyArray<string> | undefined> = [];
        worker.state.respond = (sandbox, words) => {
          sandboxes.add(sandbox);
          if (words.includes("--version")) checked.push(sandbox.providers.at(-1));
          return Option.none();
        };
        const codex = brain(Harness.make("codex")).brain;
        const listOf = (harness: string, provider: ModelProviderId, model: string) =>
          HarnessModels.make({
            harness: Harness.make(harness),
            provider,
            models: [ModelId.make(model)],
          });
        yield* Effect.gen(function* () {
          const cloudflare = yield* Executor;
          const check = cloudflare.preflight(WORKER, [codex], 1, "pull", [request.agent.brain]);
          const report = yield* check;
          assert.deepStrictEqual(report.models, [
            listOf("codex", OPENAI.provider, "gpt-5.6-sol"),
            listOf("claude", ANTHROPIC.provider, "opus"),
          ]);
          assert.deepStrictEqual(
            worker.state.lists.map(({ harness, github, providers }) => ({
              harness,
              github,
              providers,
            })),
            [
              { harness: "codex", github: null, providers: ["openai"] },
              { harness: "claude", github: null, providers: ["anthropic"] },
            ],
          );
          assert.isTrue(
            checked.length > 0 && checked.every((providers) => providers?.length === 0),
            "the checks have no credential",
          );
          assert.deepStrictEqual(
            [...sandboxes].map(({ providers }) => providers),
            [
              [[], ["openai"], []],
              [[], ["anthropic"], []],
            ],
            "each harness lists its models in a sandbox of its own",
          );
          assert.strictEqual(worker.state.sandboxes.size, 0);

          worker.state.failGrant = true;
          const ungranted = yield* check;
          assert.deepStrictEqual(ungranted.models, []);
          assert.lengthOf(worker.state.lists, 2, "a refused grant starts no harness");
          assert.isTrue(
            checked.every((providers) => providers?.length === 0),
            "a grant that failed is revoked before the next check",
          );
          worker.state.failGrant = false;

          sandboxes.clear();
          worker.state.models = {};
          const unread = yield* check;
          assert.deepStrictEqual(unread.models, []);
          const [failed] = sandboxes;
          assert.deepStrictEqual(failed?.providers.at(-1), [], "a failed list revokes the key");
          assert.strictEqual(worker.state.sandboxes.size, 0);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            executor(worker, credentials, completes, new StubStorage(), [ANTHROPIC, OPENAI]),
          ),
        );
        assert.deepStrictEqual(credentials.minted, []);
      }).pipe(Effect.scoped),
    );

    it.live("destroys the preflight's sandbox when a harness check fails", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        worker.state.respond = (_sandbox, words) =>
          words[0] === "claude"
            ? Option.some({ stdout: "", stderr: "claude: not found", exitCode: 127 })
            : Option.none();
        const error = yield* Executor.pipe(
          Effect.flatMap((cloudflare) => cloudflare.preflight(WORKER, [request.agent.brain], 1)),
          Effect.flip,
          Effect.scoped,
          Effect.provide(executor(worker, mintingProvider())),
        );
        assert.strictEqual(error._tag, "WorkerCapabilityError");
        assert.strictEqual(worker.state.sandboxes.size, 0);
      }).pipe(Effect.scoped),
    );

    it.live("reports a refused Access token and a missing image as capability gaps", () =>
      Effect.gen(function* () {
        const worker = yield* fakeWorker;
        const refused = yield* Executor.pipe(
          Effect.flatMap((cloudflare) => cloudflare.preflight(WORKER, [], 1)),
          Effect.flip,
          Effect.scoped,
          Effect.provide(
            executor(worker, mintingProvider(), completes, new StubStorage(), [ANTHROPIC], "wrong"),
          ),
        );
        worker.state.images = ["other"];
        const missing = yield* Executor.pipe(
          Effect.flatMap((cloudflare) => cloudflare.preflight(WORKER, [], 1)),
          Effect.flip,
          Effect.scoped,
          Effect.provide(executor(worker, mintingProvider())),
        );

        assert(
          Schema.is(WorkerCapabilityError)(refused) && Schema.is(WorkerCapabilityError)(missing),
        );
        assert.strictEqual(refused.capability, "credentials");
        assert.strictEqual(missing.capability, "toolchain");
        assert.include(missing.message, 'no image "usine"');
      }).pipe(Effect.scoped),
    );
  },
);

describe("sandbox shell", () => {
  const run = (url: URL, line: string, secret = ACCESS_CLIENT_SECRET) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(
        ChildProcess.make(process.execPath, [...SHELL_ARGS, SANDBOX, "--", line], {
          stdin: Stream.empty,
          env: {
            [SHELL_ENVIRONMENT.workerUrl]: url.origin,
            [SHELL_ENVIRONMENT.accessClientId]: ACCESS_CLIENT_ID,
            [SHELL_ENVIRONMENT.accessClientSecret]: secret,
          },
          extendEnv: false,
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode: Number(exitCode) };
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer]));

  it.live("attaches to a command's output after its stream drops, and keeps its exit code", () =>
    Effect.gen(function* () {
      const worker = yield* fakeWorker;
      worker.state.sandboxes.set(SANDBOX, runningSandbox(SANDBOX, request.attemptId));
      const line = "exec 'git' 'log' '--oneline'";
      worker.state.respond = (_sandbox, words) =>
        words[1] === "log"
          ? Option.some({ stdout: "abc123 first\ndef456 second\n", exitCode: 3 })
          : Option.none();
      worker.state.dropOnce.add(line);
      const result = yield* run(worker.url, line);

      assert.deepStrictEqual(result, {
        stdout: "abc123 first\ndef456 second\n",
        stderr: "",
        exitCode: 3,
      });
      assert.isTrue(worker.state.requests.some((path) => path.endsWith("/attach")));
    }).pipe(Effect.scoped),
  );

  it.live("exits 255 like ssh when the Worker refuses it or the sandbox is gone", () =>
    Effect.gen(function* () {
      const worker = yield* fakeWorker;
      const refused = yield* run(worker.url, "exec 'true'", "wrong");
      const gone = yield* run(worker.url, "exec 'true'");

      assert.strictEqual(refused.exitCode, 255);
      assert.strictEqual(gone.exitCode, 255);
      assert.include(gone.stderr, SANDBOX);
    }).pipe(Effect.scoped),
  );

  it.live("exits 255 without exposing credentials when WebSocket startup fails", () =>
    Effect.gen(function* () {
      const result = yield* run(
        new URL("https://worker.example.test"),
        "exec 'true'",
        "secret-before-newline\nsecret-after-newline",
      );

      assert.strictEqual(result.exitCode, 255);
      assert.strictEqual(result.stdout, "");
      assert.include(result.stderr, "usine sandbox shell:");
      assert.notInclude(result.stderr, "secret-before-newline");
      assert.notInclude(result.stderr, "secret-after-newline");
      assert.notInclude(result.stderr, ACCESS_CLIENT_ID);
    }),
  );
});

it.live(
  "replaces Cloudflare connections for preflight while an open attempt keeps its client",
  () =>
    Effect.gen(function* () {
      const original = yield* fakeWorker;
      const next = yield* fakeWorker;
      yield* Effect.gen(function* () {
        const service = yield* Executor;
        const workers = yield* CloudflareWorkers;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const prepared = yield* service.prepare(request);
            const address = {
              name: WORKER,
              workerUrl: next.url,
              accessClientId: Redacted.make(ACCESS_CLIENT_ID),
              accessClientSecret: Redacted.make(ACCESS_CLIENT_SECRET),
              image: CloudflareImageName.make("usine"),
              instanceType: "standard-4" as const,
              providers: [ANTHROPIC],
            };
            yield* workers.addWorker(address);
            yield* service.preflight(WORKER, [], 1);
            const added = WorkerName.make("cf-two");
            yield* workers.addWorker({ ...address, name: added });
            yield* service.preflight(added, [], 1);
            assert.strictEqual(
              next.state.requests.filter((request) => request === "GET /v1/health").length,
              2,
            );
            const originalChecks = () =>
              original.state.requests.filter((request) => request === "GET /v1/health").length;
            const before = originalChecks();
            yield* workers.removeWorker(added);
            yield* workers.addWorker({ ...address, name: added, workerUrl: original.url });
            yield* service.preflight(added, [], 1);
            assert.strictEqual(originalChecks(), before + 1);
            yield* prepared.launch(sink);
          }),
        );
        assert(original.state.requests.some((request) => request.startsWith("DELETE ")));
        assert.isFalse(next.state.requests.some((request) => request.startsWith("DELETE ")));
      }).pipe(Effect.provide(executor(original, mintingProvider())));
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  SANDBOX_TEST_TIMEOUT,
);

// The reattachment also recovers the kept sandbox, through the same retained client.
it.live(
  "uses a kept sandbox's retained client for reattach and recover after a connection change",
  () =>
    Effect.gen(function* () {
      const original = yield* fakeWorker;
      const replacement = yield* fakeWorker;
      const storage = new StubStorage();
      const records = new Map<AttemptId, CloudflareWorkerAddress>();
      const attemptConnections = {
        read: (id: AttemptId) => Effect.sync(() => Option.fromNullishOr(records.get(id))),
        write: (id: AttemptId, address: CloudflareWorkerAddress) =>
          Effect.sync(() => {
            records.set(id, address);
          }),
        remove: (id: AttemptId) =>
          Effect.sync(() => {
            records.delete(id);
          }),
      };
      const runtime = (worker: { readonly url: URL }, parent: StubParent) =>
        executor(
          worker,
          credentials,
          parent,
          storage,
          [ANTHROPIC],
          ACCESS_CLIENT_SECRET,
          stubAttemptRuntime(storage, parent),
          { attemptConnections },
        );
      let working = yield* Deferred.make<void>();
      const blocks: StubParent = () =>
        Deferred.succeed(working, undefined).pipe(Effect.andThen(Effect.never));
      const credentials = mintingProvider();
      const retain = Effect.gen(function* () {
        const service = yield* Executor;
        const prepared = yield* service.prepare(request);
        const running = yield* Effect.forkChild(prepared.launch(sink));
        yield* Deferred.await(working);
        yield* Fiber.interrupt(running);
      }).pipe(Effect.scoped);
      const address = (worker: { readonly url: URL }) => ({
        name: WORKER,
        workerUrl: worker.url,
        accessClientId: Redacted.make(ACCESS_CLIENT_ID),
        accessClientSecret: Redacted.make(ACCESS_CLIENT_SECRET),
        image: CloudflareImageName.make("usine"),
        instanceType: "standard-4" as const,
        providers: [ANTHROPIC],
      });
      yield* retain.pipe(Effect.provide(runtime(original, blocks)));

      yield* Effect.gen(function* () {
        const service = yield* Executor;
        const workers = yield* CloudflareWorkers;
        const kept = original.state.sandboxes.get(SANDBOX);
        assert(kept !== undefined);
        assert.isTrue(kept.held);
        const live = yield* service.isLive(request.attemptId);
        assert.isTrue(live);
        let committed = false;
        original.state.respond = (_sandbox, words) => {
          if (words[0] !== "git") return Option.none();
          if (words.includes("status"))
            return Option.some({ stdout: " M src/index.ts\n", exitCode: 0 });
          if (words.includes("diff")) return Option.some({ stdout: "src/index.ts\0", exitCode: 0 });
          if (words.includes("commit")) committed = true;
          return committed && words.includes("HEAD")
            ? Option.some({ stdout: `${"c".repeat(40)}\n`, exitCode: 0 })
            : Option.none();
        };
        yield* workers.addWorker(address(replacement));
        yield* service.preflight(WORKER, [], 1);
        const salvages: Array<AttemptSalvage> = [];
        const creates = original.state.requests.filter(
          (line) => line === `PUT /v1/sandboxes/${SANDBOX}`,
        ).length;
        working = yield* Deferred.make<void>();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const prepared = yield* service.prepare(
              CheckoutRequest.make({ ...request, reattach: true }),
            );
            const running = yield* Effect.forkChild(prepared.launch(sink));
            yield* Deferred.await(working);
            yield* Fiber.interrupt(running);
          }),
        );
        assert.strictEqual(
          original.state.requests.filter((line) => line === `PUT /v1/sandboxes/${SANDBOX}`).length,
          creates,
          "reattachment reuses the original sandbox",
        );
        assert.isTrue(kept.held);
        assert.include(kept.github, `${TOKEN_PREFIX}2`, "refreshes the retained sandbox's token");
        yield* service.recover(
          keptCheckoutRecovery(request),
          { ...sink, salvage: (salvage) => Effect.sync(() => void salvages.push(salvage)) },
          Effect.succeed(COMMIT_AUTHOR),
        );
        assert.deepStrictEqual(
          salvages.map(({ _tag }) => _tag),
          ["Pushed"],
        );
        assert.isTrue(
          kept.commands.some(
            (line) => line.includes("'push'") && line.includes(request.salvageRef),
          ),
        );
        assert.isFalse(original.state.sandboxes.has(SANDBOX));
        assert.include(replacement.state.requests, "GET /v1/health");
        assert.isFalse(replacement.state.requests.some((line) => line.includes(SANDBOX)));
      }).pipe(Effect.provide(runtime(replacement, blocks)));
    }).pipe(Effect.scoped),
  SANDBOX_TEST_TIMEOUT,
);
