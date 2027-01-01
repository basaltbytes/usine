// SDK sessions answer through Promises, including the test's.
// @effect-diagnostics newPromise:off -- the scripted SDK speaks promises.
// @effect-diagnostics asyncFunction:off -- the scripted SDK speaks promises.
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, HarnessSession, HarnessSessionId } from "@usine/core/agent/session";
import { jsonKey } from "@usine/core/json-key";
import { WorkerName } from "@usine/core/worker";
import { Effect, FileSystem, Layer, Option, Result, Schema } from "effect";
import { Toolkit } from "effect/ai";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { LocalProcess } from "../../src/child-host/child-host.ts";
import { catalog, HarnessCatalog } from "../../src/harness/catalog.ts";
import { claudeRuntime } from "../../src/harness/claude/claude.ts";
import { ClaudeSdk, type ClaudeQueryOptions } from "../../src/harness/claude/sdk.ts";
import { codexAppServerLive } from "../../src/harness/codex/app-server.ts";
import { codexRuntime } from "../../src/harness/codex/codex.ts";
import { Harnesses } from "../../src/harness/registry.ts";
import { type HarnessRuntime, ProbeTarget } from "../../src/harness/runtime.ts";
import {
  admitSupervisor,
  runSupervisorTurn,
  SupervisorSeat,
  SupervisorTurn,
} from "../../src/harness/supervisor/turn.ts";
import { HostLoginLock, WorkingDirectory } from "../../src/runtime.ts";

const brainOf = (harness: string, model: string) =>
  BrainSpec.make({
    harness: Harness.make(harness),
    model: ModelId.make(model),
    options: { effort: Effort.make("medium") },
  });

const seat = SupervisorSeat.make({
  host: LocalProcess.make(),
  placement: "computer",
  worker: WorkerName.make("computer"),
  cwd: WorkingDirectory.make("/conversation"),
  environment: { HOME: "/Users/ada", PATH: "/usr/bin" },
  credential: "host-login",
  restored: false,
});

const registry = <E, R>(harness: string, runtime: Effect.Effect<HarnessRuntime, E, R>) =>
  Layer.unwrap(
    Effect.map(runtime, (opened) =>
      Harnesses.layerFrom(
        HarnessCatalog.make({
          descriptors: catalog.descriptors.filter(({ id }) => id === harness),
        }),
        [opened],
      ),
    ),
  );

const turn = (brain: BrainSpec, saved = Option.none<HarnessSession>(), at = seat) =>
  runSupervisorTurn(
    SupervisorTurn.make({
      session: AgentSessionId.make("conversation-1"),
      brain,
      seat: SupervisorSeat.make({ ...at, restored: Option.isSome(saved) }),
      saved,
      usage: Option.none(),
      message: "What needs me?",
    }),
    Toolkit.empty,
  );

const CODEX = fileURLToPath(new URL("../fixtures/computer-codex.mjs", import.meta.url));
const CodexEntry = Schema.fromJsonString(
  Schema.Struct({
    launch: Schema.String.pipe(Schema.Array, Schema.optionalKey),
    method: Schema.optionalKey(Schema.String),
    params: Schema.optionalKey(Schema.Json),
  }),
);

/** A seat with a scripted Codex in its home folder, and what that Codex logged. */
const codexHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "usine-codex-" });
  yield* fs.writeFileString(
    `${home}/codex`,
    `#!/bin/sh\nexec "${process.execPath}" "${CODEX}" "$@"\n`,
    { mode: 0o755 },
  );
  const log = Effect.gen(function* () {
    const lines = yield* fs.readFileString(`${home}/codex.jsonl`);
    return yield* Effect.forEach(lines.trim().split("\n"), (line) =>
      Schema.decodeEffect(CodexEntry)(line),
    );
  });
  const cwd = WorkingDirectory.make(`${home}/conversation`);
  yield* fs.makeDirectory(cwd);
  const environment = { HOME: home, PATH: `${home}:/usr/bin:/bin` };
  return { home, there: SupervisorSeat.make({ ...seat, cwd, environment }), log };
});

/**
 * The first hook decision about a call, which fails when no installed hook decides. Claude Code
 * doesn't ask `canUseTool` about a call that a managed rule allows, but it runs every hook, and one
 * that denies wins.
 */
const hookDecision = (options: ClaudeQueryOptions, name: string, input: Schema.Json) =>
  Promise.any(
    (options.hooks?.PreToolUse ?? [])
      .flatMap(({ hooks }) => hooks)
      .map(async (hook) => {
        const output = await hook(
          {
            hook_event_name: "PreToolUse",
            session_id: "session-1",
            transcript_path: "/transcript",
            cwd: "/conversation",
            tool_name: name,
            tool_input: input,
            tool_use_id: "call-2",
          },
          "call-2",
          { signal: new AbortController().signal },
        );
        const decided = "hookSpecificOutput" in output ? output.hookSpecificOutput : undefined;
        if (decided?.hookEventName !== "PreToolUse") throw new Error("The hook decides nothing");
        return decided.permissionDecision;
      }),
  );

describe("a supervisor session on a member's computer", () => {
  it.effect("keeps Claude Code's permission checks and loads none of the member's settings", () =>
    Effect.gen(function* () {
      const opened: Array<ClaudeQueryOptions> = [];
      const sdk = Layer.succeed(ClaudeSdk)({
        open: (_input, options) => {
          opened.push(options);
          return {
            close: () => undefined,
            interrupt: () => Promise.resolve(),
            supportedModels: () => Promise.resolve([{ value: "claude-sonnet-5-5" }]),
            usesApiKey: () => Promise.resolve(false),
            async *[Symbol.asyncIterator]() {
              yield { type: "system", subtype: "init", session_id: options.sessionId ?? "" };
              yield { type: "result", subtype: "success", result: "Nothing waits for you." };
            },
          };
        },
      });
      const live = registry("claude", claudeRuntime).pipe(Layer.provide(sdk));
      const brain = brainOf("claude", "claude-sonnet-5-5");
      yield* turn(brain).pipe(Effect.provide(live));
      const saved = HarnessSession.make({
        id: HarnessSessionId.make("11111111-1111-4111-8111-111111111111"),
        cwd: "/conversation",
      });
      yield* turn(brain, Option.some(saved)).pipe(Effect.provide(live));
      const [options, resumed] = opened;
      assert(options !== undefined && resumed !== undefined);
      assert.strictEqual(resumed.resume, saved.id);
      for (const { env, settingSources, strictMcpConfig, verbatimPrompts } of opened) {
        assert.deepStrictEqual(settingSources, []);
        assert.isTrue(strictMcpConfig, "no MCP server of the member's starts");
        assert.isTrue(verbatimPrompts, "no text of a prompt is a command");
        assert.strictEqual(env?.["CLAUDE_CODE_DISABLE_ATTACHMENTS"], "1");
      }
      assert.strictEqual(options.permissionMode, "default");
      assert.isUndefined(options.allowDangerouslySkipPermissions);
      assert.sameMembers(Array.isArray(options.tools) ? options.tools : [], [
        "Read",
        "Grep",
        "Glob",
      ]);
      const { canUseTool } = options;
      assert(canUseTool !== undefined);
      const refused = yield* Effect.promise(() =>
        canUseTool(
          "Read",
          { file_path: "/etc/hosts" },
          { signal: new AbortController().signal, toolUseID: "call-1", requestId: "request-1" },
        ),
      );
      assert.strictEqual(refused?.behavior, "deny");

      const read = yield* Effect.promise(() =>
        hookDecision(options, "Read", { file_path: "/etc/hosts" }),
      );
      assert.strictEqual(read, "deny");
      const command = yield* Effect.promise(() =>
        hookDecision(options, "Bash", { command: "cat /etc/hosts" }),
      );
      assert.strictEqual(command, "deny");
    }).pipe(
      Effect.provide([NodeServices.layer, NodeCrypto.layer]),
      Effect.provideService(HostLoginLock, { withLock: () => (effect) => effect }),
      Effect.scoped,
    ),
  );

  it.live("starts every Codex process and thread in its sandbox, without the member's tools", () =>
    Effect.gen(function* () {
      const { there, log } = yield* codexHome;
      const brain = brainOf("codex", "gpt-6-astra");
      const live = registry("codex", codexRuntime).pipe(Layer.provide(codexAppServerLive));
      const target = ProbeTarget.make({
        host: LocalProcess.make(),
        environment: there.environment,
        placement: "computer",
        credential: "host-login",
        worker: seat.worker,
        machine: Option.none(),
      });
      const { report, ready } = yield* Effect.gen(function* () {
        const harnesses = yield* Harnesses;
        const { inspect, preflight } = yield* harnesses.runtime(brain.harness);
        assert(inspect !== undefined);
        return { report: yield* inspect(target), ready: yield* preflight(brain, target) };
      }).pipe(Effect.provide(live));
      assert.isTrue(report.signedIn);
      assert.strictEqual(ready._tag, "HarnessReady");
      const saved = HarnessSession.make({
        id: HarnessSessionId.make("thread-1"),
        cwd: there.cwd,
      });
      yield* turn(brain, Option.none(), there).pipe(Effect.provide(live));
      yield* turn(brain, Option.some(saved), there).pipe(Effect.provide(live));

      const entries = yield* log;
      const launches = entries.flatMap(({ launch }) => (launch === undefined ? [] : [launch]));
      assert.lengthOf(
        launches,
        4,
        "the inspection, the preflight, and the new and resumed threads",
      );
      for (const launch of launches) {
        assert.includeMembers(
          [...launch],
          [
            'sandbox_mode="read-only"',
            'web_search="disabled"',
            "features.hooks=false",
            "notify=[]",
            "skills.include_instructions=false",
            'cli_auth_credentials_store="file"',
          ],
        );
        assert.notInclude(launch, 'sandbox_mode="danger-full-access"');
      }
      const paramsOf = (name: string) =>
        entries.flatMap(({ method, params }) => (method === name ? [params] : []));
      for (const method of ["thread/start", "thread/resume"]) {
        const threads = paramsOf(method);
        assert.lengthOf(threads, 1, method);
        assert.deepInclude(threads[0], {
          sandbox: "read-only",
          approvalPolicy: "never",
          config: { mcp_servers: { "team.files": { enabled: false }, other: { enabled: false } } },
        });
      }
      const turns = paramsOf("turn/start");
      assert.lengthOf(turns, 2);
      for (const started of turns)
        assert.deepInclude(started, {
          sandboxPolicy: { type: "readOnly", networkAccess: false },
        });
    }).pipe(
      Effect.provide([NodeServices.layer, NodeCrypto.layer]),
      Effect.provideService(HostLoginLock, { withLock: () => (effect) => effect }),
      Effect.scoped,
    ),
  );

  it.live("starts no Codex thread with rules, which run commands outside the sandbox", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home, there, log } = yield* codexHome;
      const live = registry("codex", codexRuntime).pipe(Layer.provide(codexAppServerLive));
      const brain = brainOf("codex", "gpt-6-astra");
      const layer = (name: Schema.JsonObject, disabledReason: string | null = null) => ({
        name,
        version: "1",
        config: {},
        disabledReason,
      });
      const system = layer({ type: "system", file: `${home}/system/config.toml` });
      const project = { type: "project", dotCodexFolder: `${home}/conversation/.codex` };
      const run = Effect.fn(function* (layers: ReadonlyArray<Schema.Json>) {
        yield* fs.writeFileString(`${home}/layers.json`, jsonKey(layers));
        return yield* turn(brain, Option.none(), there).pipe(Effect.provide(live), Effect.result);
      });
      yield* fs.makeDirectory(`${home}/conversation/.codex/rules`, { recursive: true });
      yield* fs.writeFileString(`${home}/conversation/.codex/rules/project.rules`, "");
      const untrusted = yield* run([system, layer(project, "The project isn't trusted")]);
      assert.isTrue(Result.isSuccess(untrusted), "Codex loads no rules of an untrusted project");
      const trusted = yield* run([system, layer(project)]);
      assert(Result.isFailure(trusted));
      yield* fs.makeDirectory(`${home}/system/rules`, { recursive: true });
      yield* fs.writeFileString(`${home}/system/rules/readme.md`, "");
      const documented = yield* run([system]);
      assert.isTrue(Result.isSuccess(documented));
      yield* fs.writeFileString(`${home}/system/rules/default.rules`, "");
      const refused = yield* run([system]);
      assert(Result.isFailure(refused));
      assert.include(
        refused.failure.message,
        `Codex has rules in ${home}/system/rules, which can run commands outside its sandbox.`,
      );
      const entries = yield* log;
      const threads = entries.filter(({ method }) => method === "thread/start");
      assert.lengthOf(threads, 2, "a refused turn starts no thread");
    }).pipe(
      Effect.provide([NodeServices.layer, NodeCrypto.layer]),
      Effect.provideService(HostLoginLock, { withLock: () => (effect) => effect }),
      Effect.scoped,
    ),
  );

  it("admits only a harness's own login, on a harness that confines itself to reading", () => {
    const at = (harness: string, credential: "host-login" | "gateway-api-key") =>
      Result.isSuccess(
        admitSupervisor(catalog, brainOf(harness, "test/model"), credential, "read", "computer"),
      );
    assert.isTrue(at("claude", "host-login"));
    assert.isTrue(at("codex", "host-login"));
    assert.isFalse(at("claude", "gateway-api-key"));
    assert.isFalse(at("codex", "gateway-api-key"));
    assert.isFalse(at("pi", "host-login"));
    assert.isFalse(at("opencode", "host-login"));
  });
});
