// @module-tag timing
import { NodeFileSystem } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { catalog, HarnessCatalog } from "@usine/agents/harness";
import { Harnesses, type HarnessRuntime, type ProbeTarget } from "@usine/agents/harness/node";
import { AttachmentId } from "@usine/core/conversation";
import {
  attachmentPath,
  SeatRequest,
  SupervisorPlacement,
  SupervisorSource,
} from "@usine/agents/supervisor";
import { InstanceScope, PermissionGrant, ProjectScope } from "@usine/core/access";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessReady, HarnessUnavailableError } from "@usine/core/agent/capability";
import { AgentSessionId, HarnessSession, HarnessSessionId } from "@usine/core/agent/session";
import { ProjectId } from "@usine/core/project";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { WorkerName } from "@usine/core/worker";
import { ConfigProvider, Effect, Exit, FileSystem, Layer, Option, Scope } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { hostPlacementLayer } from "../../src/supervisor/supervisor.ts";

const brain = BrainSpec.make({
  harness: Harness.make("claude"),
  model: ModelId.make("claude-sonnet-5-5"),
  options: { effort: Effort.make("low") },
});
const local = WorkerName.make("local");
const conversation = AgentSessionId.make("conversation-1");
const project = ProjectScope.make({ project: ProjectId.make("factory") });

/** The orchestrator's environment: the variables that local attempts get, and secrets they don't. */
const environment = {
  HOME: "/Users/ada",
  PATH: "/usr/local/bin:/usr/bin:/bin",
  USER: "ada",
  USINE_GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----",
  USINE_ADMIN_TOKEN: "admin-token",
};

/**
 * A Claude Code runtime whose preflight answers `readiness` and records each target. Its sessions
 * are never opened.
 */
const preflighting = (
  readiness: () => HarnessReady | HarnessUnavailableError,
  targets: Array<ProbeTarget>,
) => {
  const unused = () => Effect.die("The placement opens no session");
  const runtime: HarnessRuntime = {
    id: brain.harness,
    open: unused,
    complete: unused,
    stop: unused,
    preflight: (_brain, target) =>
      Effect.sync(() => {
        targets.push(target);
        return readiness();
      }),
  };
  return Harnesses.layerFrom(
    HarnessCatalog.make({
      descriptors: catalog.descriptors.filter(({ id }) => id === brain.harness),
    }),
    [runtime],
  );
};

/** Fails every command: no container runtime, test container, or other process starts. */
const noProcesses = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
  ChildProcessSpawner.make(() => Effect.die("The host placement starts no process")),
);

/** The host placement under a fresh directory, with `harnesses`. */
const placementIn = <E>(harnesses: Layer.Layer<Harnesses, E>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "supervisor-host-" });
    const context = yield* Layer.build(
      hostPlacementLayer({ worker: local, root: `${root}/host` }).pipe(
        Layer.provide(Layer.mergeAll(harnesses, noProcesses, NodeFileSystem.layer)),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: environment }))),
      ),
    );
    return { root, placement: yield* Effect.provideContext(SupervisorPlacement, context) };
  });

/** An exported tree of `repository` under `root`, with a README and a nested source file. */
const exportedTree = (root: string, repository: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = `${root}/trees/${repository.replace("/", "-")}`;
    yield* fs.makeDirectory(`${directory}/src`, { recursive: true });
    yield* fs.writeFileString(`${directory}/README.md`, `# ${repository}\n`);
    yield* fs.writeFileString(`${directory}/src/main.ts`, "export const answer = 42;\n");
    return SupervisorSource.make({
      repository: RepositoryName.make(repository),
      revision: CommitSha.make("0123456789abcdef0123456789abcdef01234567"),
      directory,
    });
  });

describe("the supervisor on the orchestrator host", () => {
  it.live("stages uploads under generated names for only the turn that requested them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { placement } = yield* placementIn(
        preflighting(() => HarnessReady.make({ harness: brain.harness }), []),
      );
      const reference = {
        id: AttachmentId.make("c96f9856-8992-4625-9605-b51f7649aef9"),
        name: "../../private.txt",
        mediaType: "text/plain",
        size: 2,
      };
      const request = SeatRequest.make({
        conversation,
        harness: brain.harness,
        model: brain.model,
        sources: [],
        attachments: [{ reference, data: new Uint8Array([79, 75]) }],
      });
      const path = yield* Effect.gen(function* () {
        const seat = yield* placement.open(request);
        const file = attachmentPath(seat.cwd, reference);
        assert.strictEqual(file, `${seat.cwd}/.usine-attachments/${reference.id}.txt`);
        const text = yield* fs.readFileString(file);
        assert.strictEqual(text, "OK");
        return file;
      }).pipe(Effect.scoped);
      const remains = yield* fs.exists(path);
      assert.isFalse(remains);
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect(
    "opens each turn on this host with the local worker's login, the attempts' environment, and the source as files of its working directory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { root, placement } = yield* placementIn(
          preflighting(() => HarnessReady.make({ harness: brain.harness }), []),
        );
        assert.strictEqual(placement.kind, "host");
        const source = yield* exportedTree(root, "acme/app");
        const request = SeatRequest.make({
          conversation,
          harness: brain.harness,
          model: brain.model,
          sources: [source],
        });
        const scope = yield* Scope.make();
        const seat = yield* placement.open(request).pipe(Scope.provide(scope));
        assert.strictEqual(seat.host._tag, "LocalProcess");
        assert.strictEqual(seat.worker, local);
        assert.strictEqual(seat.credential, "host-login");
        assert.isFalse(seat.restored, "a first turn has no saved session");
        assert.deepStrictEqual(seat.environment, {
          HOME: "/Users/ada",
          PATH: "/usr/local/bin:/usr/bin:/bin",
          USER: "ada",
          ENABLE_CLAUDEAI_MCP_SERVERS: "0",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        });
        assert(seat.cwd.startsWith(`${root}/host/`));
        // Real files, so that search tools that don't follow links find them.
        const readme = yield* fs.stat(`${seat.cwd}/acme/app/README.md`);
        assert.strictEqual(readme.type, "File");
        const main = yield* fs.readFileString(`${seat.cwd}/acme/app/src/main.ts`);
        assert.strictEqual(main, "export const answer = 42;\n");
        // Pi keeps a conversation's sessions under the working directory's `.usine`.
        yield* fs.makeDirectory(`${seat.cwd}/.usine/pi/sessions`, { recursive: true });
        yield* fs.writeFileString(`${seat.cwd}/.usine/pi/sessions/session-1.jsonl`, "{}\n");
        yield* fs.writeFileString(`${seat.cwd}/notes.md`, "written by the turn\n");
        yield* placement.save(seat);
        yield* Scope.close(scope, Exit.void);
        const kept = yield* fs.exists(`${seat.cwd}/acme/app`);
        assert.isFalse(kept, "the turn's copy of the source goes when the turn ends");
        const written = yield* fs.exists(`${seat.cwd}/notes.md`);
        assert.isFalse(written, "so does what the turn wrote there");
        const sessions = yield* fs.exists(`${seat.cwd}/.usine/pi/sessions/session-1.jsonl`);
        assert.isTrue(sessions, "the harness's saved sessions stay for the next turn");

        const saved = (cwd: string) =>
          Option.some(HarnessSession.make({ id: HarnessSessionId.make("session-1"), cwd }));
        const next = yield* placement
          .open(SeatRequest.make({ ...request, saved: saved(seat.cwd) }))
          .pipe(Effect.scoped);
        assert.strictEqual(
          next.cwd,
          seat.cwd,
          "every turn of a conversation starts in one directory",
        );
        assert.isTrue(next.restored, "the next turn reopens the session saved on this host");
        const fromContainer = yield* placement
          .open(
            SeatRequest.make({
              ...request,
              saved: saved(`${root}/conversations/0a1b/workspace`),
            }),
          )
          .pipe(Effect.scoped);
        assert.isFalse(
          fromContainer.restored,
          "a session saved in a container home starts again on the host",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect(
    "admits only instance admins, whose turns have the harness's tools, and tells every other member why",
    () =>
      Effect.gen(function* () {
        const { placement } = yield* placementIn(
          preflighting(() => HarnessReady.make({ harness: brain.harness }), []),
        );
        const admin = [PermissionGrant.make({ permission: "admin", scope: InstanceScope.make() })];
        const operator = [
          PermissionGrant.make({ permission: "read", scope: project }),
          PermissionGrant.make({ permission: "operate", scope: project }),
          PermissionGrant.make({ permission: "maintain", scope: project }),
        ];
        assert.deepStrictEqual(placement.refusal(admin), Option.none());
        for (const grants of [operator, []]) {
          const refused = placement.refusal(grants);
          assert(Option.isSome(refused));
          assert.strictEqual(
            refused.value.message,
            "On this instance the supervisor runs on its host with the harness's tools. Only instance admins can ask it.",
          );
        }
        assert.strictEqual(placement.tools, "all");
        const seat = yield* placement
          .open(
            SeatRequest.make({
              conversation,
              harness: brain.harness,
              model: brain.model,
              sources: [],
            }),
          )
          .pipe(Effect.scoped);
        assert.strictEqual(seat.tools, "all");
      }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect(
    "is ready when the harness passes the preflight of local attempts, and says why when it doesn't, without a container runtime",
    () =>
      Effect.gen(function* () {
        const targets: Array<ProbeTarget> = [];
        let readiness: HarnessReady | HarnessUnavailableError = HarnessReady.make({
          harness: brain.harness,
        });
        const { placement } = yield* placementIn(preflighting(() => readiness, targets));
        const unavailable = yield* placement.unavailable;
        const checked = yield* placement.checked;
        const ready = yield* placement.brainUnavailable(brain);
        assert.deepStrictEqual(
          [unavailable, checked, ready],
          [Option.none(), Option.none(), Option.none()],
        );
        const [target] = targets;
        assert(target !== undefined, "the placement ran the harness's preflight");
        assert.strictEqual(target.host._tag, "LocalProcess");
        assert.strictEqual(target.placement, "local");
        assert.strictEqual(target.credential, "host-login");
        assert.strictEqual(target.worker, local);
        assert.notProperty(target.environment, "USINE_GITHUB_APP_PRIVATE_KEY");

        const other = BrainSpec.make({ ...brain, model: ModelId.make("claude-opus-5-5") });
        readiness = HarnessUnavailableError.make({
          harness: brain.harness,
          capability: "login",
          message:
            "Claude Code needs a subscription login or API key. Run claude auth login on the worker.",
        });
        const refused = yield* placement.brainUnavailable(other);
        assert(Option.isSome(refused));
        assert.include(refused.value.message, "Run claude auth login");
      }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );
});
