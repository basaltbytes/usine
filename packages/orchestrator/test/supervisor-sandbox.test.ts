// @module-tag timing
import { NodeCrypto, NodeFileSystem } from "@effect/platform-node";
import { Harness } from "@usine/core/agent/brain";
import { anthropic, openai } from "@usine/core/agent/provider";
import { WorkerName } from "@usine/core/worker";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { InstanceDirectory, InstanceId } from "@usine/core/instance";
import { SupervisorPlacement } from "@usine/agents/supervisor";
import { ConfigProvider, Context, FileSystem, Layer, Schema, SubscriptionRef } from "effect";
import {
  podman,
  type RuntimeState,
  spawning,
} from "../../executor/test/supervisor/runtime-fixture.ts";
import {
  fakeUpstream,
  type Received,
  redirectingUpstream,
} from "../../executor/test/supervisor/upstream-fixture.ts";
import { hostModelRoute } from "@usine/executor/supervisor";
import { hostHttpClientLayer } from "../src/http-client.ts";
import { CurrentInstance } from "../src/current-instance/current-instance.ts";
import {
  SupervisorSourceTrees,
  supervisorSandboxLayer,
  supervisorSourcesLayer,
} from "../src/supervisor-sandbox.ts";
import { RepositoryName } from "@usine/core/repository";
import {
  GitHubIdentity,
  RepositoryToken,
  RepositoryUnreachableError,
} from "@usine/github/identity";
import {
  accessReport,
  fixedGitHubAccess,
  inspectedGitHubAccess,
  ownedByOtherAccount,
  ownedByOtherAccountWithSibling,
} from "./support/github-access.ts";
import { TestClock } from "effect/testing";
import { assert, describe, it } from "@effect/vitest";
import { type SupervisorPlacementService, SupervisorUnavailable } from "@usine/agents/supervisor";
import { DateTime, Effect, Logger, Option, Redacted, Schedule, Stream } from "effect";
import { reportSupervisorAvailability } from "../src/supervisor-sandbox.ts";
import { accessProblemText } from "../src/github-access/explanation.ts";
import { instanceModelRoute } from "../src/model-route.ts";

const warningsIn = (warnings: Array<unknown>) =>
  Logger.make<unknown, void>(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  });

const missing = SupervisorUnavailable.make({
  message:
    "Supervisor sessions run in a container, and Podman or Docker isn't installed on the orchestrator host",
});

const unavailable: SupervisorPlacementService = {
  kind: "container",
  tools: "read",
  refusal: () => Option.none(),
  unavailable: Effect.succeedSome(missing),
  changes: missing.pipe(Option.some, Stream.succeed),
  checked: Effect.succeedSome(missing),
  recheck: Effect.succeedSome(missing),
  brainUnavailable: () => Effect.die("the test checks no credential"),
  open: () => Effect.die("the test opens no sandbox"),
  run: () => Effect.die("the test opens no sandbox"),
  save: () => Effect.die("the test opens no sandbox"),
};

const remoteWorker = {
  name: "remote",
  kind: "ssh",
  destination: "worker",
  root: "/srv/usine",
  max_concurrent_attempts: 1,
  gateway: {
    domain: "gw.internal",
    destination: "gateway",
    admin_token_env: "TEST_GATEWAY_TOKEN",
  },
} as const;
const supervisor = { harness: "claude", model: "claude-sonnet-5-5", effort: "medium" } as const;

/** The configuration of an instance with `workers`. */
const instanceWith = (
  workers: ReadonlyArray<unknown>,
  settings: (typeof UsineConfig.Encoded)["settings"] = {},
) =>
  Effect.gen(function* () {
    const config = yield* Schema.decodeUnknownEffect(UsineConfig)({
      version: 1,
      repos: [],
      settings,
      workers,
    });
    return LoadedInstance.make({
      config,
      agents: [],
      invalidAgents: [],
      loops: [],
      quarantinedLoops: [],
      warnings: [],
    });
  });

describe("the supervisor's model route", () => {
  it.effect("is the host's without a worker gateway, and the gateway's with one", () =>
    Effect.gen(function* () {
      const worker = WorkerName.make("supervisor-test");
      const local = yield* instanceWith([
        { name: "local", kind: "local", root: "/srv/usine", max_concurrent_attempts: 1 },
      ]);
      const host = yield* instanceModelRoute(local, worker);
      assert.strictEqual(host.kind, "host");
      const missing = yield* host.missing(Harness.make("codex"), [openai]);
      assert(Option.isSome(missing));
      assert.include(missing.value, "has no OpenAI credential on this orchestrator host");
      const gateway = yield* instanceWith([remoteWorker]);
      // Neither the route nor its credential check opens an SSH forward before a turn.
      const remote = yield* instanceModelRoute(gateway, worker);
      assert.strictEqual(remote.kind, "gateway");
      const unknown = yield* remote.missing(Harness.make("codex"), [openai]);
      assert.deepStrictEqual(unknown, Option.none());
    }).pipe(
      Effect.scoped,
      Effect.provide([
        NodeFileSystem.layer,
        NodeCrypto.layer,
        spawning(() => assert.fail("the route runs no command")),
        ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: "/nonexistent-usine-home" })),
      ]),
    ),
  );
});

describe("the supervisor's host model route on this orchestrator's HTTP client", () => {
  it.live("keeps the host credential off a redirect's host", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "usine-host-" });
      yield* fs.makeDirectory(`${home}/.claude`);
      yield* fs.writeFileString(
        `${home}/.claude/settings.json`,
        '{"env":{"ANTHROPIC_API_KEY":"sk-ant-host"}}',
      );
      const received: Array<Received> = [];
      const elsewhere = yield* fakeUpstream(received);
      const upstream = yield* redirectingUpstream(elsewhere);
      const http = yield* Layer.build(hostHttpClientLayer);
      const route = yield* hostModelRoute({
        environment: { HOME: home },
        upstreams: { [anthropic.slot]: upstream },
      }).pipe(Effect.provideContext(http));
      const failure = yield* route
        .request(anthropic.slot, "/v1/messages", '{"model":"m"}', {
          "content-type": "application/json",
        })
        .pipe(Effect.flip);
      assert.include(failure.message, "with a redirect");
      assert.deepStrictEqual(received, [], "the redirect's host received nothing");
    }).pipe(Effect.scoped, Effect.provide([NodeFileSystem.layer, NodeCrypto.layer])),
  );
});

describe("the supervisor's availability at startup", () => {
  it.effect("warns, with the reason, when the configured supervisor can't run", () =>
    Effect.gen(function* () {
      const warnings: Array<unknown> = [];
      yield* reportSupervisorAvailability(true, unavailable).pipe(
        Effect.withLogger(warningsIn(warnings)),
      );
      assert.deepStrictEqual(warnings, [
        [
          "The configured supervisor is unavailable on this orchestrator",
          {
            reason:
              "Supervisor sessions run in a container, and Podman or Docker isn't installed on the orchestrator host",
          },
        ],
      ]);
    }),
  );
});

const sandboxLayer = (
  directory: InstanceDirectory,
  current: SubscriptionRef.SubscriptionRef<LoadedInstance>,
) =>
  supervisorSandboxLayer(directory, InstanceId.make("00000000-0000-4000-8000-000000000001")).pipe(
    Layer.provide(
      Layer.mock(CurrentInstance)({
        get: SubscriptionRef.get(current),
        changes: SubscriptionRef.changes(current),
      }),
    ),
  );

it.effect(
  "skips image preparation and pull warnings until a reload configures the supervisor",
  () => {
    const calls: Array<ReadonlyArray<string>> = [];
    const warnings: Array<unknown> = [];
    const runtime: RuntimeState = {
      starts: true,
      pull: { stdout: "", stderr: "registry unavailable", exitCode: 1 },
    };
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const temporary = yield* fs.makeTempDirectoryScoped();
      const directory = InstanceDirectory.make(temporary);
      const unset = yield* instanceWith([remoteWorker]);
      const current = yield* SubscriptionRef.make(unset);
      const context = yield* Layer.build(sandboxLayer(directory, current));
      const sandbox = Context.get(context, SupervisorPlacement);
      const waitForReason = (text: string) =>
        TestClock.withLive(
          sandbox.unavailable.pipe(
            Effect.repeat({
              schedule: Schedule.spaced("10 millis"),
              until: (reason) => Option.exists(reason, ({ message }) => message.includes(text)),
            }),
            Effect.timeout("25 seconds"),
          ),
        );
      const paused = waitForReason("waiting for a supervisor configuration");
      yield* paused;
      yield* TestClock.adjust("2 minutes");
      assert.isEmpty(calls.filter(([, command]) => command === "image" || command === "pull"));
      assert.isEmpty(warnings);

      const configured = yield* instanceWith([remoteWorker], { supervisor });
      yield* SubscriptionRef.set(current, configured);
      yield* waitForReason("registry unavailable");
      assert.lengthOf(
        calls.filter(([, command]) => command === "pull"),
        1,
      );
      yield* SubscriptionRef.set(current, unset);
      yield* paused;
      yield* TestClock.adjust("2 minutes");
      assert.lengthOf(
        calls.filter(([, command]) => command === "pull"),
        1,
      );
      assert.lengthOf(warnings, 1);

      runtime.pull = { stdout: "", exitCode: 0 };
      yield* SubscriptionRef.set(current, configured);
      const checked = yield* sandbox.checked;
      assert.deepStrictEqual(checked, Option.none());
    }).pipe(
      Effect.scoped,
      Effect.provide([NodeFileSystem.layer, NodeCrypto.layer, podman(calls, [], runtime)]),
      Effect.withLogger(warningsIn(warnings)),
    );
  },
);

for (const settings of [
  { supervisor_limits: { conversation_size_mib: 73 } },
  { supervisor_limits: { conversation_size_mib: 73 }, supervisor_image_pull_timeout_minutes: 2 },
]) {
  const pullTimeout = settings.supervisor_image_pull_timeout_minutes;
  it.effect(
    `applies supervisor limits and image pull timeout ${pullTimeout ?? "unset"} from settings`,
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const temporary = yield* fs.makeTempDirectoryScoped();
        const directory = InstanceDirectory.make(temporary);
        const loaded = yield* instanceWith([remoteWorker], { ...settings, supervisor });
        const current = yield* SubscriptionRef.make(loaded);
        const calls: Array<ReadonlyArray<string>> = [];
        const commands = spawning((command, args) => {
          if (command === "podman") {
            if (args[0] === "image") return { stdout: "", exitCode: 1 };
            if (args[0] === "pull")
              return {
                stdout: "",
                exitCode: 0,
                duration:
                  calls.filter(([, verb]) => verb === "pull").length === 1 ? "11 minutes" : 0,
              };
            return { stdout: args[0] === "info" ? "true" : "", exitCode: 0 };
          }
          return undefined;
        }, calls);
        const context = yield* Layer.build(
          sandboxLayer(directory, current).pipe(Layer.provide(commands)),
        );
        const sandbox = Context.get(context, SupervisorPlacement);
        yield* TestClock.withLive(
          Effect.sleep("10 millis").pipe(
            Effect.repeat({ until: () => calls.some(([, command]) => command === "pull") }),
          ),
        );
        yield* TestClock.adjust("119 seconds");
        assert.lengthOf(
          calls.filter(([, command]) => command === "pull"),
          1,
        );
        yield* TestClock.adjust(pullTimeout === undefined ? "541 seconds" : "61 seconds");
        assert.lengthOf(
          calls.filter(([, command]) => command === "pull"),
          pullTimeout === undefined ? 1 : 2,
        );
        const checked = yield* sandbox.checked;
        assert.deepStrictEqual(checked, Option.none());
        const check = calls.find(([, command]) => command === "run") ?? [];
        assert.isTrue(check.some((arg) => arg.includes(`tmpfs-size=${73 * 1024 ** 2}`)));
      }).pipe(Effect.scoped, Effect.provide([NodeFileSystem.layer, NodeCrypto.layer])),
  );
}

describe("the supervisor's source", () => {
  const repository = RepositoryName.make("Humans-Connexion/OSports_Odoo");
  const today = 'The GitHub App installation has no access to "Humans-Connexion/OSports_Odoo"';

  /** Builds the source trees over an App that answers with `repositoryToken`. */
  const sourcesWith = (
    repositoryToken: GitHubIdentity["Service"]["repositoryToken"],
    access: Layer.Layer<never>,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* fs.makeTempDirectoryScoped();
      const sources = yield* Layer.build(
        supervisorSourcesLayer(InstanceDirectory.make(folder)).pipe(
          Layer.provide(Layer.mock(GitHubIdentity)({ kind: "app", repositoryToken })),
          Layer.provide(access),
          Layer.provide(
            spawning((_command, args) => ({
              stdout: args.includes("rev-parse") ? "0123456789abcdef0123456789abcdef01234567" : "",
              exitCode: 0,
            })),
          ),
        ),
      );
      return Context.get(sources, SupervisorSourceTrees);
    });

  /** Prepares the source of `repository` for a turn, with an App that can't read it. */
  const prepare = (access: Layer.Layer<never>) =>
    Effect.gen(function* () {
      const sources = yield* sourcesWith(
        (requested) =>
          Effect.fail(
            RepositoryUnreachableError.make({
              repository: requested,
              reason: "not-installed",
              message: today,
            }),
          ),
        access,
      );
      return yield* sources.prepare([repository]).pipe(Effect.flip);
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer));

  it.effect("asks for one read token per repository", () =>
    Effect.gen(function* () {
      const asked: Array<readonly [repository: string, permissions: string]> = [];
      const sources = yield* sourcesWith((requested, permissions) => {
        asked.push([requested, permissions]);
        return Effect.succeed(
          RepositoryToken.make({
            value: Redacted.make("ghs_read"),
            expiresAt: DateTime.makeUnsafe("2026-12-25T01:00:00Z"),
            username: "x-access-token",
          }),
        );
      }, Layer.empty);
      yield* sources.prepare([repository, RepositoryName.make("acme/app")]);
      assert.sameDeepMembers(asked, [
        [repository, "read"],
        ["acme/app", "read"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("fails a turn on a repository that the App can't read with the problem's text", () =>
    Effect.gen(function* () {
      const problem = ownedByOtherAccount(repository);
      const failure = yield* prepare(Option.some(accessReport([problem])).pipe(fixedGitHubAccess));
      assert.strictEqual(failure.message, accessProblemText(problem));
      assert.strictEqual(
        failure.message,
        "GitHub App can't be installed on Humans-Connexion. andril-huco owns the App, and Humans-Connexion owns Humans-Connexion/OSports_Odoo. GitHub installs a private App only on the account that owns it. Transfer the App to Humans-Connexion under Advanced in the App settings, then ask an owner of Humans-Connexion to install it. To create another App under Humans-Connexion instead, stop usine and run usine replace-github-app. Open advanced settings: https://github.com/settings/apps/usine-andril/advanced",
      );
    }),
  );

  it.effect("names no other repository of the access problem in the turn's text", () =>
    Effect.gen(function* () {
      const failure = yield* prepare(
        inspectedGitHubAccess([ownedByOtherAccountWithSibling(repository)]),
      );
      assert.strictEqual(failure.message, accessProblemText(ownedByOtherAccount(repository)));
      assert.notInclude(failure.message, "OSports_Odoo-roadmap");
    }),
  );

  it.effect("keeps the identity's text without an access problem or an access check", () =>
    Effect.gen(function* () {
      const unexplained = yield* prepare(Option.some(accessReport([])).pipe(fixedGitHubAccess));
      assert.strictEqual(unexplained.message, today);
      // A personal identity has no access check.
      const personal = yield* prepare(Layer.empty);
      assert.strictEqual(personal.message, today);
    }),
  );
});
