// The fake SDK's queries answer with Promises.
// @effect-diagnostics newPromise:off -- the scripted SDK speaks promises.
// @effect-diagnostics asyncFunction:off -- the scripted SDK speaks promises.
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { HarnessReport } from "@usine/core/computer";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { WorkerName } from "@usine/core/worker";
import { Deferred, Effect, Fiber, FileSystem, Layer, Option, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { LocalProcess } from "../../src/child-host/child-host.ts";
import { catalog, HarnessCatalog } from "../../src/harness/catalog.ts";
import { Harnesses } from "../../src/harness/registry.ts";
import { claudeRuntime } from "../../src/harness/claude/claude.ts";
import {
  type ClaudeModelInfo,
  type ClaudeQueryOptions,
  ClaudeSdk,
} from "../../src/harness/claude/sdk.ts";
import { CodexAppServer } from "../../src/harness/codex/app-server.ts";
import { codexRuntime } from "../../src/harness/codex/codex.ts";
import { CODEX_MEMBER_HOME } from "../../src/harness/codex/home.ts";
import { type HarnessRuntime, ProbeTarget } from "../../src/harness/runtime.ts";
import { meetsMinimum, releaseOf } from "../../src/harness/version.ts";
import { HostLoginLock } from "../../src/runtime.ts";
import { CODEX_CLI_VERSION } from "../../src/preflight/preflight.ts";
import { collectLogs, fieldsOf, NEWER_CODEX } from "../logs.ts";

const EMAIL = "ada@example.com";
const chatgptPlus = { type: "chatgpt", email: EMAIL, planType: "plus" };

/**
 * A `claude` or `codex` on `PATH` that prints `version`, and its login status, with which it exits
 * with `exitCode`. It appends its arguments to `calls` in the home folder.
 */
const installed = (command: string, version: string, status = "{}", exitCode = 0) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const script = `#!/bin/sh\necho "$*" >> '${directory}/calls'\ncase "$*" in *--version*) echo '${version}';; *) echo '${status}'; exit ${exitCode};; esac\n`;
    yield* fs.writeFileString(`${directory}/${command}`, script, { mode: 0o755 });
    return ProbeTarget.make({
      host: LocalProcess.make(),
      environment: { HOME: directory, PATH: directory },
      placement: "computer",
      credential: "host-login",
      worker: WorkerName.make("computer"),
      machine: Option.none(),
    });
  });

/** The runtime as `Harnesses` registers it, which is how a computer reaches it. */
const registered = <E, R>(harness: string, runtime: Effect.Effect<HarnessRuntime, E, R>) =>
  Effect.gen(function* () {
    const opened = yield* runtime;
    const descriptors = catalog.descriptors.filter(({ id }) => id === harness);
    return yield* Effect.flatMap(Harnesses, ({ runtime: get }) => get(Harness.make(harness))).pipe(
      Effect.provide(Harnesses.layerFrom(HarnessCatalog.make({ descriptors }), [opened])),
    );
  });
const claudeCode = registered("claude", claudeRuntime);
const codex = registered("codex", codexRuntime);

const inspect = <E, R>(runtime: Effect.Effect<HarnessRuntime, E, R>, target: ProbeTarget) =>
  Effect.flatMap(runtime, ({ inspect: report }) =>
    report === undefined ? Effect.die("The harness reports nothing") : report(target),
  );

/** Claude Code's SDK, which adds the options of each session that opens to `opened`. */
const sdkWith = (
  opened: Array<ClaudeQueryOptions>,
  models: ReadonlyArray<ClaudeModelInfo> = [{ value: "sonnet", displayName: "Sonnet 5.5" }],
) =>
  Layer.succeed(ClaudeSdk)({
    open: (_input, options) => {
      opened.push(options);
      return {
        close: () => undefined,
        interrupt: () => Promise.resolve(),
        supportedModels: () => Promise.resolve(models),
        usesApiKey: () => Promise.resolve(false),
        [Symbol.asyncIterator]: () => {
          throw new Error("The report reads no message");
        },
      };
    },
  });
const sdk = sdkWith([]);

const appServer = (account: Effect.Effect<Schema.Json>) =>
  Layer.succeed(CodexAppServer)({
    stop: () => Effect.void,
    open: () =>
      Effect.succeed({
        close: Effect.void,
        notify: () => Effect.void,
        notifications: Stream.empty,
        request: (_operation: string, method: string) =>
          Effect.map(
            method === "account/read" ? account : Effect.succeed(null),
            (signedIn): Schema.Json =>
              method === "account/read"
                ? { account: signedIn, requiresOpenaiAuth: true }
                : method === "model/list"
                  ? {
                      data: [
                        { id: "gpt-6-astra", model: "gpt-6-astra", displayName: "GPT-6 Astra" },
                        { id: "gpt-old", model: "gpt-old", displayName: "Old", hidden: true },
                      ],
                      nextCursor: null,
                    }
                  : {},
          ),
      }),
  });

const run = Effect.provideService(HostLoginLock, { withLock: () => (effect) => effect });

describe("the report of a member's computer", () => {
  it.effect("names the plan, the version, and the models, and never the account's email", () =>
    Effect.gen(function* () {
      const claudeTarget = yield* installed(
        "claude",
        "2.1.400 (Claude Code)",
        `{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max","email":"${EMAIL}"}`,
      );
      const opened: Array<ClaudeQueryOptions> = [];
      const claude = yield* inspect(claudeCode, claudeTarget).pipe(Effect.provide(sdkWith(opened)));
      assert.lengthOf(opened, 1);
      const confined = { settingSources: [], tools: [], strictMcpConfig: true };
      assert.deepInclude(opened[0], confined, "the check starts none of the member's tools");
      assert.strictEqual(opened[0]?.env?.["CLAUDE_CODE_DISABLE_ATTACHMENTS"], "1");
      assert.deepInclude(claude, { found: true, meetsMinimum: true, signedIn: true });
      assert.deepStrictEqual(claude.version, Option.some("2.1.400"));
      assert.strictEqual(Option.getOrNull(claude.signIn), "Claude Max");
      assert.deepStrictEqual(
        claude.models.map(({ id, label }) => `${id}: ${label}`),
        ["sonnet: Sonnet 5.5"],
      );
      const fs = yield* FileSystem.FileSystem;
      const calls = yield* fs.readFileString(`${claudeTarget.environment["HOME"]}/calls`);
      // An API key in the member's settings file would show as the login, but no session uses it.
      assert.include(calls, "--setting-sources= auth status --json\n");
      const codexTarget = yield* installed("codex", "codex-cli 0.177.1");
      const chatgpt = yield* inspect(codex, codexTarget).pipe(
        Effect.provide(appServer(Effect.succeed(chatgptPlus))),
      );
      assert.strictEqual(Option.getOrNull(chatgpt.signIn), "ChatGPT Plus");
      assert.deepStrictEqual(
        chatgpt.models.map(({ label }) => label),
        ["GPT-6 Astra"],
      );
      const sent = yield* Schema.encodeEffect(
        HarnessReport.pipe(Schema.Array, Schema.toCodecJson, Schema.fromJsonString),
      )([claude, chatgpt]);
      assert.notInclude(sent, EMAIL);
    }).pipe(run, Effect.provide([NodeServices.layer, NodeCrypto.layer]), Effect.scoped),
  );

  it.effect("reports a harness whose sign-in check never answers as signed out", () =>
    Effect.gen(function* () {
      const target = yield* installed("codex", "codex-cli 0.177.1");
      const asked = yield* Deferred.make<void>();
      const stalled = Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never));
      const inspecting = yield* inspect(codex, target).pipe(
        Effect.provide(appServer(stalled)),
        Effect.forkScoped,
      );
      yield* Deferred.await(asked);
      yield* TestClock.adjust("44 seconds");
      assert.isUndefined(inspecting.pollUnsafe());
      yield* TestClock.adjust("1 second");
      const report = yield* Fiber.join(inspecting);
      assert.deepInclude(report, { found: true, meetsMinimum: true, signedIn: false });
    }).pipe(run, Effect.provide([NodeServices.layer, NodeCrypto.layer]), Effect.scoped),
  );

  it.effect("tells a missing, an old, and a signed-out harness apart", () =>
    Effect.gen(function* () {
      const old = yield* installed("claude", "2.0.9 (Claude Code)");
      const outdated = yield* inspect(claudeCode, old);
      assert.deepInclude(outdated, { found: true, meetsMinimum: false, signedIn: false });
      const out = yield* installed("codex", "codex-cli 0.177.1");
      const signedOut = yield* inspect(codex, out);
      assert.deepInclude(signedOut, { found: true, meetsMinimum: true, signedIn: false });
      // `out` has no `claude` on its PATH.
      const missing = yield* inspect(claudeCode, out);
      assert.deepInclude(missing, { found: false, meetsMinimum: false });
    }).pipe(
      Effect.provide([sdk, appServer(Effect.succeed(null))]),
      run,
      Effect.provide([NodeServices.layer, NodeCrypto.layer]),
      Effect.scoped,
    ),
  );

  it.effect("says what to do about a Codex sign-in that is only in the keychain", () =>
    Effect.gen(function* () {
      const runtime = yield* codex;
      const brain = BrainSpec.make({
        harness: Harness.make("codex"),
        model: ModelId.make("gpt-6-astra"),
        options: { effort: Effort.make("low") },
      });
      const at = Effect.fn(function* (exitCode: number) {
        const target = yield* installed("codex", "codex-cli 0.177.1", "", exitCode);
        const member = { ...target.environment, [CODEX_MEMBER_HOME]: "/Users/ada/.codex" };
        const own = ProbeTarget.make({ ...target, environment: member });
        const report = yield* inspect(Effect.succeed(runtime), own);
        assert.isFalse(report.signedIn);
        const refused = yield* runtime.preflight(brain, own);
        assert(refused._tag === "HarnessUnavailableError");
        return { problem: Option.getOrNull(report.problem), refusal: refused.message };
      });
      const keychain = yield* at(0);
      assert.include(keychain.problem, 'cli_auth_credentials_store = "file"');
      assert.strictEqual(keychain.refusal, keychain.problem);
      const signedOut = yield* at(1);
      assert.isNull(signedOut.problem);
      assert.include(signedOut.refusal, "Run codex login");
    }).pipe(
      Effect.provide(appServer(Effect.succeed(null))),
      Effect.provide([NodeServices.layer, NodeCrypto.layer]),
      Effect.scoped,
    ),
  );

  it.effect("reports at most 200 models, with names that fit", () =>
    Effect.gen(function* () {
      const target = yield* installed(
        "claude",
        "2.1.400",
        '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}',
      );
      const models = Array.from({ length: 201 }, (_, index) => ({
        value: `model-${index}`,
        displayName: "x".repeat(201),
      }));
      const { models: reported } = yield* inspect(claudeCode, target).pipe(
        Effect.provide(sdkWith([], models)),
      );
      assert.lengthOf(reported, 200);
      assert.strictEqual(reported[0]?.label, "x".repeat(200));
    }).pipe(run, Effect.provide([NodeServices.layer, NodeCrypto.layer]), Effect.scoped),
  );

  it.effect(
    "refuses a turn on a harness older than the minimum, and takes and logs a newer one",
    () => {
      const logs = collectLogs(["Info"]);
      return Effect.gen(function* () {
        const brain = BrainSpec.make({
          harness: Harness.make("codex"),
          model: ModelId.make("gpt-6-astra"),
          options: { effort: Effort.make("low") },
        });
        const runtime = yield* codex;
        const newer = yield* installed("codex", "codex-cli 9.0.0");
        const ready = yield* runtime.preflight(brain, newer);
        assert.strictEqual(ready._tag, "HarnessReady");
        assert.deepStrictEqual(fieldsOf(logs.records, NEWER_CODEX), [
          {
            harness: "codex",
            worker: "computer",
            placement: "computer",
            version: "9.0.0",
            decoders: CODEX_CLI_VERSION,
          },
        ]);
        const older = yield* installed("codex", "codex-cli 0.100.0");
        const refused = yield* runtime.preflight(brain, older);
        assert(refused._tag === "HarnessUnavailableError");
        assert.include(refused.message, "Codex 0.100.0. Update it to 0.164.0 or later.");
      }).pipe(
        Effect.provide(appServer(Effect.succeed(chatgptPlus))),
        Effect.provide([NodeServices.layer, NodeCrypto.layer, logs.layer]),
        Effect.scoped,
      );
    },
  );

  it.effect("takes a turn when a wrapper's own line starts with the name of the Codex CLI", () =>
    Effect.gen(function* () {
      const brain = BrainSpec.make({
        harness: Harness.make("codex"),
        model: ModelId.make("gpt-6-astra"),
        options: { effort: Effort.make("low") },
      });
      const runtime = yield* codex;
      const wrapped = yield* installed(
        "codex",
        "codex-cli-wrapper: using /usr/bin/codex\ncodex-cli 0.177.1",
      );
      const ready = yield* runtime.preflight(brain, wrapped);
      assert.strictEqual(ready._tag, "HarnessReady");
    }).pipe(
      Effect.provide(appServer(Effect.succeed(chatgptPlus))),
      Effect.provide([NodeServices.layer, NodeCrypto.layer]),
      Effect.scoped,
    ),
  );

  it("accepts the minimum version and later ones", () => {
    const meets = (output: string, minimum: string) =>
      meetsMinimum(releaseOf(output), releaseOf(minimum));
    assert.isTrue(meets("codex-cli 0.164.0", "0.164.0"));
    assert.isTrue(meets("codex-cli 1.0.0", "0.164.0"));
    assert.isTrue(meets("codex-cli 0.164.10", "0.164.9"));
    assert.isFalse(meets("codex-cli 0.163.99", "0.164.0"));
    assert.isFalse(meets("codex-cli 0.164.0-beta.1", "0.164.0"));
    assert.isFalse(meets("unknown", "0.164.0"));
  });
});
