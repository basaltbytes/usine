import { assert, it } from "@effect/vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AgentName } from "@usine/core/agent";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, ChildSession } from "@usine/core/agent/session";
import { WorkerName } from "@usine/core/worker";
import { Effect, Exit, Option } from "effect";
import { LocalProcess, RemoteShell } from "../src/child-host/child-host.ts";
import { catalog } from "../src/harness/catalog.ts";
import { toolServer } from "../src/harness/claude/sdk.ts";
import { serveClaudeTools } from "../src/harness/claude/tools.ts";
import { serveCodexTools } from "../src/harness/codex/tools.ts";
import { childContinuation } from "../src/harness/continuation.ts";
import { servePiTools } from "../src/harness/pi/tools.ts";
import { hostToolNames } from "../src/harness/tools.ts";
import { openWithTools } from "../src/harness/runtime.ts";
import {
  AgentResultError,
  ChildRequest,
  ChildSessionJournal,
  type HostTool,
  WorkingDirectory,
} from "../src/runtime.ts";

const read = (group: string): HostTool => ({
  name: `${group}.read`,
  group,
  description: `${group}.read: Read`,
  parameters: { type: "object" },
  call: () => Effect.succeed({ isError: false, text: group }),
});
const set = { tools: [read("test"), read("other")] };
const id = AgentSessionId.make("plugin-tools");

it.effect("registers distinct plugin names and translates calls back to dotted names", () =>
  Effect.gen(function* () {
    const claude = yield* serveClaudeTools(set);
    const codex = yield* serveCodexTools(set, id);
    const pi = yield* servePiTools(set);
    assert(Option.isSome(codex.dynamicTools));
    for (const [i, group] of ["test", "other"].entries()) {
      const server = claude.server[i];
      assert(server !== undefined);
      assert.equal(server.name, group);
      assert.equal(server.tools[0]?.name, "read");
      assert.equal(claude.toolName(`mcp__${group}__read`), `${group}.read`);
      const answer = yield* Effect.promise(() =>
        server.call("read", Option.some({}), Option.some("id"), new AbortController().signal),
      );
      assert.equal(answer.text, group);
      const namespace = codex.dynamicTools.value[i];
      assert.equal(namespace?.name, group);
      assert.equal(namespace?.tools[0]?.name, "read");
      assert.equal(
        codex.toolName({ type: "dynamicToolCall", id: "id", namespace: group, tool: "read" }),
        `${group}.read`,
      );
      const request = codex.serve({
        method: "item/tool/call",
        params: {
          threadId: "thread",
          turnId: "turn",
          callId: "id",
          namespace: group,
          tool: "read",
          arguments: {},
        },
      });
      assert(Option.isSome(request));
      const reply = yield* request.value;
      assert.deepEqual(reply, {
        success: true,
        contentItems: [{ type: "inputText", text: group }],
      });
      assert.equal(pi.definitions[i]?.name, `${group}_read`);
      assert.equal(pi.toolName(`${group}_read`), `${group}.read`);
    }
  }).pipe(Effect.scoped),
);

it.effect("rejects reserved, oversized and duplicate plugin aliases", () =>
  Effect.gen(function* () {
    const rule = { maxLength: 5, reserved: new Set(["read"]) };
    const tool = read("test");
    const list = { ...tool, name: "test.list" };
    const valid = yield* hostToolNames({ tools: [list] }, rule);
    assert.deepEqual(valid.name("list"), Option.some("test.list"));
    for (const tools of [[tool], [{ ...tool, name: "test.search" }], [list, list]]) {
      const exit = yield* Effect.exit(hostToolNames({ tools }, rule));
      assert(Exit.isFailure(exit));
    }
    const flat = yield* Effect.exit(hostToolNames({ tools: [list] }, rule, "flat"));
    assert(Exit.isFailure(flat));
  }),
);

it.effect("marks Claude MCP calls replayable and treats an empty tool use ID as missing", () =>
  Effect.gen(function* () {
    const calls: Array<Parameters<HostTool["call"]>> = [];
    const claude = yield* serveClaudeTools({
      tools: [
        {
          ...read("test"),
          call: (...args) =>
            Effect.sync(() => {
              calls.push(args);
              return { text: "ok", isError: false };
            }),
        },
      ],
    });
    const [group] = claude.server;
    assert(group !== undefined);
    const server = toolServer(group);
    const client = new Client({ name: "test", version: "1" });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    yield* Effect.addFinalizer(() => Effect.promise(() => client.close()));
    yield* Effect.promise(() => server.connect(remote));
    yield* Effect.promise(() => client.connect(local));
    for (const meta of [{}, { "claudecode/toolUseId": "" }, { "claudecode/toolUseId": "id" }])
      yield* Effect.promise(() => client.callTool({ name: "read", _meta: meta }));
    assert.deepEqual(calls, [
      [{}, Option.none(), "replayable"],
      [{}, Option.none(), "replayable"],
      [{}, Option.some("id"), "replayable"],
    ]);
  }).pipe(Effect.scoped),
);

const remote = RemoteShell.make({
  destination: "worker",
  sshEnvironment: {},
  ssh: { command: "ssh", args: [] },
});
const hosts = {
  local: LocalProcess.make(),
  ssh: RemoteShell.make({ ...remote, container: { runtime: "docker", name: "attempt" } }),
  "exe.dev": remote,
  cloudflare: RemoteShell.make({ ...remote, destination: "sandbox" }),
};
const supported = [
  ["claude", ["local", "ssh", "exe.dev", "cloudflare"]],
  ["codex", ["local", "ssh", "exe.dev", "cloudflare"]],
  ["opencode", ["local", "ssh", "exe.dev"]],
  ["pi", ["local"]],
] as const;

it.effect("opens coding sessions on the server with only the attempt's tools", () =>
  Effect.gen(function* () {
    for (const [harness, kinds] of supported)
      for (const kind of kinds) {
        const child = ChildSession.make({
          id,
          parentId: AgentSessionId.make("parent"),
          agent: AgentName.make("developer"),
          brain: BrainSpec.make({
            harness: Harness.make(harness),
            model: ModelId.make("model"),
            options: { effort: Effort.make("off") },
          }),
          gatewayCredential: harness === "pi" ? Option.none() : Option.some("api-key"),
        });
        const request = ChildRequest.make({
          session: child,
          worker: WorkerName.make("worker"),
          host: hosts[kind],
          machine: Option.none(),
          environment: {},
          cwd: WorkingDirectory.make("/work"),
          prompt: "Read",
        });
        const sessions = childContinuation(catalog, {
          stop: () => Effect.void,
          open: openWithTools((spec, _start, _policy, tools) =>
            Effect.gen(function* () {
              assert.equal(spec.admitted.role.hostTools, tools.tools.length > 0);
              const [tool] = tools.tools;
              const message =
                tool === undefined ? "empty" : (yield* tool.call({}, Option.some("call"))).text;
              return yield* AgentResultError.make({ sessionId: Option.some(id), message });
            }),
          ),
        });
        const withTools = yield* Effect.flip(
          sessions.launch(ChildRequest.make({ ...request, hostTools: set })),
        );
        assert.equal(withTools.message, "test", `${kind} ${harness}`);
        const without = yield* Effect.flip(sessions.launch(request));
        assert.equal(without.message, "empty");
      }
  }).pipe(Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop), Effect.scoped),
);
