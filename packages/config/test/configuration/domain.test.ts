import { AgentFile } from "../../src/agent.ts";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { assert, describe, expect, it } from "@effect/vitest";
import { Array as Arr, Effect, Equal, Option, Result, Schema } from "effect";
import {
  CapabilityProfile,
  catalog,
  HarnessCatalog,
  HarnessDescriptor,
  Lacking,
} from "@usine/agents/harness";
import {
  brainAdmissionProblems,
  supervisorAdmissionProblems,
  supervisorHarnesses,
} from "../../src/instance/admission.ts";
import { LoadedInstance } from "../../src/instance/instance.ts";
import { Settings, UsineConfig } from "../../src/factory.ts";
import { InstancePath } from "../../src/file.ts";
import {
  commit,
  configurationDiff,
  configurationEntities,
  Configuration,
  ConfigurationChange,
  ConfigurationEntity,
  ConfigurationEntityKey,
  ConfigurationEntityId,
  replay,
  validateConfiguration,
} from "../../src/configuration/store.ts";
import { fixture, initialChanges, metadata, parser, zero } from "./support.ts";

const NO_RESUME = "This test's harness reopens no saved session";

/** The harness catalog, with every profile of `harness` lacking `resume-session`. */
const withoutResume = (harness: string) =>
  HarnessCatalog.make({
    descriptors: catalog.descriptors.map((descriptor) =>
      descriptor.id === harness
        ? HarnessDescriptor.make({
            ...descriptor,
            capabilities: Arr.map(descriptor.capabilities, (profile) =>
              CapabilityProfile.make({
                ...profile,
                supported: profile.supported.filter((supported) => supported !== "resume-session"),
                lacking: [
                  ...profile.lacking,
                  Lacking.make({ capability: "resume-session", reason: NO_RESUME }),
                ],
              }),
            ),
          })
        : descriptor,
    ),
  });

describe("configuration domain without layers", () => {
  it.effect("routes errors in a mixed configuration draft to each entity's editor", () =>
    Effect.gen(function* () {
      const draft = (
        kind: ConfigurationEntityKey["kind"],
        name: string,
        value: Schema.JsonObject,
      ) =>
        ConfigurationEntity.make({
          key: ConfigurationEntityKey.make({ kind, identifier: ConfigurationEntityId.make(name) }),
          value,
        });
      const error = yield* Effect.flip(
        validateConfiguration(parser, [
          draft("settings", "instance", { version: 3 }),
          draft("worker", "local", { name: "local", kind: "unknown" }),
          draft("repository", "acme/app", { name: "acme/app", tags: 1 }),
          draft("binding", "admin", {
            name: "admin",
            role: "admin",
            member: 0,
            scope: { _tag: "Instance" },
          }),
          draft("rule", "review", {
            name: "review",
            scope: { _tag: "Instance" },
            trigger: { on: "pr" },
            instruction: "Review.",
          }),
        ]),
      );
      expect(new Set(error.problems.map(({ file }) => file))).toEqual(
        new Set([
          "settings:instance",
          "worker:local",
          "repository:acme/app",
          "binding:admin",
          "rule:review",
        ]),
      );
      expect(
        error.problems.find(({ file }) => file === "settings:instance")?.details,
      ).toMatchObject([{ path: ["version"] }]);
    }),
  );

  it.effect.each(["acme/one", `{ expression: '"acme/one"' }`])(
    "refuses a second schedule match when saving the loop or its project with repository %s",
    (repository) =>
      Effect.gen(function* () {
        const instance = yield* fixture;
        const loop = yield* parser.parseLoopFile(
          InstancePath.make("projects/app/loops/nightly.md"),
          `---
trigger: { on: schedule, cron: '0 3 * * *', if: 'true' }
agent: developer
repository: ${repository}
---
Check the build.
`,
        );
        const entities = (repositories: [string, ...string[]]) =>
          Schema.decodeEffect(UsineConfig)({
            version: 2,
            repos: [{ name: "acme/one" }, { name: "acme/two" }],
            projects: [{ id: "app", name: "App", repositories }],
          }).pipe(
            Effect.map((config) =>
              configurationEntities(LoadedInstance.make({ ...instance, config, loops: [loop] })),
            ),
          );
        const one = yield* entities(["acme/one"]);
        const two = yield* entities(["acme/one", "acme/two"]);
        const saved = yield* commit(
          parser,
          Configuration.empty,
          zero,
          configurationDiff([], one),
          metadata,
        );
        for (const [current, changes] of [
          [Configuration.empty, configurationDiff([], two)],
          [saved.configuration, configurationDiff(one, two)],
        ] as const) {
          const error = yield* commit(parser, current, current.number, changes, metadata).pipe(
            Effect.flip,
          );
          assert(error._tag === "ConfigurationInvalid");
          expect(error.problems.map(({ message }) => message)).toEqual([
            'Loop "app/nightly" matches 2 repositories in its project. A schedule loop with `repository:` must match exactly one repository.',
          ]);
        }
      }),
  );

  it.effect(
    "admits an OpenCode Go agent only on a worker whose gateway holds the plan's slot",
    () =>
      Effect.gen(function* () {
        const config = yield* parser.parseUsineYaml(
          InstancePath.make("usine.yaml"),
          ["openai-responses", "opencode-go"]
            .map(
              (slot) => `  - name: ${slot}-worker
    kind: ssh
    destination: ${slot}.example
    root: /srv/usine
    gateway:
      domain: gw.internal
      destination: usine-gateway
      admin_token_env: USINE_GATEWAY_ADMIN_TOKEN
      llm_providers: [${slot}]`,
            )
            .reduce((yaml, worker) => `${yaml}\n${worker}`, "version: 1\nrepos: []\nworkers:"),
        );
        const agent = yield* parser.parseAgentFile(
          InstancePath.make("agents/go.md"),
          "---\nharness: opencode\nmodel: opencode-go/glm-5.3\neffort: low\n---\nWork.\n",
        );
        const problems = brainAdmissionProblems(config, [agent]);
        expect(problems.map(({ message }) => message)).toEqual([
          'Agent "go" on worker "openai-responses-worker": opencode cannot run as coding-agent at container: lacks credential-route (OpenCode uses an OpenAI API key, from the attempt or held by the gateway, or an OpenCode Go or Google key held by the gateway; it uses no login of its own)',
        ]);
      }),
  );

  it.effect(
    "admits host-login harnesses on a private boxd worker with managed_sign_ins: true while keeping api-key admission for keyed harnesses",
    () =>
      Effect.gen(function* () {
        const config = yield* parser.parseUsineYaml(
          InstancePath.make("usine.yaml"),
          `version: 1
repos: []
workers:
  - name: boxd-private
    kind: ssh
    root: /home/boxd/.usine
    provisioner:
      provider: boxd
      token_env: BOXD_API_KEY
      snapshot: usine-attempt
      isolated: false
      managed_sign_ins: true
  - name: boxd-private-keyed
    kind: ssh
    root: /home/boxd/.usine
    provisioner:
      provider: boxd
      token_env: BOXD_API_KEY
      snapshot: usine-attempt
      isolated: false
      managed_sign_ins: true
      api_keys:
        openai: OPENAI_API_KEY
`,
        );
        const claude = yield* parser.parseAgentFile(
          InstancePath.make("agents/claude.md"),
          "---\nharness: claude\nmodel: claude-sonnet-4-6\neffort: medium\n---\nWork.\n",
        );
        const codex = yield* parser.parseAgentFile(
          InstancePath.make("agents/codex.md"),
          "---\nharness: codex\nmodel: gpt-5.4\neffort: medium\n---\nWork.\n",
        );
        const antigravity = yield* parser.parseAgentFile(
          InstancePath.make("agents/antigravity.md"),
          "---\nharness: antigravity\nmodel: gemini-3.1-pro\neffort: medium\n---\nWork.\n",
        );
        const opencode = yield* parser.parseAgentFile(
          InstancePath.make("agents/opencode.md"),
          "---\nharness: opencode\nmodel: gpt-5.4\neffort: low\n---\nWork.\n",
        );
        const problems = brainAdmissionProblems(config, [claude, codex, antigravity, opencode]);
        // Claude, Codex, and Antigravity are admitted on both workers via host-login (or api-key);
        // OpenCode has no host-login route, so it is refused only on the worker without api_keys.openai.
        expect(problems.map(({ message }) => message)).toEqual([
          'Agent "opencode" on worker "boxd-private": opencode cannot run as coding-agent at container: lacks credential-route (OpenCode uses an OpenAI API key, from the attempt or held by the gateway, or an OpenCode Go or Google key held by the gateway; it uses no login of its own)',
        ]);
      }),
  );

  it.effect(
    "refuses to save an OpenCode agent whose model names a provider that OpenCode doesn't list, and still reads one that an earlier version stored unless it is also refused for another reason",
    () =>
      Effect.gen(function* () {
        const instance = yield* fixture;
        // Each machine gets the provisioner's OpenAI key, so only the model's provider is refused.
        const config = yield* parser.parseUsineYaml(
          InstancePath.make("usine.yaml"),
          `version: 1
repos: []
workers:
  - name: pool
    kind: ssh
    root: /srv/usine
    provisioner:
      provider: boxd
      token_env: BOXD_API_KEY
      snapshot: usine-attempt
`,
        );
        const entities = configurationEntities(
          LoadedInstance.make({
            ...instance,
            config,
            loops: [],
            agents: instance.agents.map((file) =>
              AgentFile.make({
                ...file,
                harness: Harness.make("opencode"),
                model: ModelId.make("anthropic/claude-x"),
              }),
            ),
          }),
        );
        const changes = configurationDiff([], entities);
        const error = yield* commit(parser, Configuration.empty, zero, changes, metadata).pipe(
          Effect.flip,
        );
        assert(error._tag === "ConfigurationInvalid");
        expect(error.problems.map(({ file, message }) => ({ file, message }))).toEqual([
          {
            file: "agents/developer.md",
            message:
              'Agent "developer" on worker "pool": opencode cannot run as coding-agent at container: lacks model-provider (OpenCode has no provider "anthropic" for the model "anthropic/claude-x". Choose one of openai, opencode-go, google as <provider>/<model>; a model ID without a provider is openai\'s.)',
          },
        ]);
        const stored = yield* validateConfiguration(parser, entities);
        expect(stored.agents.map(({ model }) => model)).toEqual(["anthropic/claude-x"]);
        const replayed = yield* replay(parser, Configuration.empty, zero, changes, metadata);
        const save = (change: ConfigurationChange) =>
          commit(parser, replayed.configuration, replayed.configuration.number, [change], metadata);
        const unrelated = yield* save(
          ConfigurationChange.make({
            key: ConfigurationEntityKey.make({
              kind: "repository",
              identifier: ConfigurationEntityId.make("acme/extra"),
            }),
            before: Option.none(),
            after: Option.some({ name: "acme/extra" }),
          }),
        ).pipe(Effect.flip);
        assert(unrelated._tag === "ConfigurationInvalid");
        expect(unrelated.problems.map(({ file }) => file)).toEqual(["agents/developer.md"]);
        const agent = changes.find(({ key }) => key.kind === "agent");
        assert(agent !== undefined);
        const legacy = yield* Effect.fromOption(agent.after).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)),
        );
        const repaired = yield* save(
          ConfigurationChange.make({
            key: agent.key,
            before: agent.after,
            after: Option.some({ ...legacy, model: "gpt-test" }),
          }),
        );
        assert(Option.isSome(repaired.configuration.instance));
        expect(repaired.configuration.instance.value.agents.map(({ model }) => model)).toEqual([
          "gpt-test",
        ]);
        // A worker without an API key adds a refusal that earlier versions also made.
        const keyless = yield* validateConfiguration(parser, [
          ...entities,
          ConfigurationEntity.make({
            key: ConfigurationEntityKey.make({
              kind: "worker",
              identifier: ConfigurationEntityId.make("local"),
            }),
            value: { name: "local", kind: "local" },
          }),
        ]).pipe(Effect.flip);
        expect(keyless.problems.map(({ file }) => file)).toEqual(["agents/developer.md"]);
        expect(keyless.problems[0].message).toMatch(
          /on worker "local": .*lacks model-provider .*lacks credential-route /u,
        );
      }),
  );

  it.effect("refuses a Pi coding agent on an SSH worker before storing configuration", () =>
    Effect.gen(function* () {
      const instance = yield* fixture;
      const entities = configurationEntities(
        LoadedInstance.make({
          ...instance,
          agents: instance.agents.map((file) =>
            AgentFile.make({ ...file, harness: Harness.make("pi") }),
          ),
        }),
      ).map((entity) =>
        entity.key.kind === "worker"
          ? ConfigurationEntity.make({
              ...entity,
              value: {
                name: entity.key.identifier,
                kind: "ssh",
                destination: "worker.example",
                root: "/srv/usine",
              },
            })
          : entity,
      );
      const result = yield* commit(
        parser,
        Configuration.empty,
        zero,
        configurationDiff([], entities),
        metadata,
      ).pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure._tag).toBe("ConfigurationInvalid");
        if (result.failure._tag === "ConfigurationInvalid") {
          expect(result.failure.problems).toHaveLength(2);
          for (const problem of result.failure.problems) {
            expect(problem.file).toBe("agents/developer.md");
            expect(problem.message).toContain("coding-agent at container: lacks container");
            expect(problem.message).toContain("Pi runs its tools in the orchestrator process");
          }
        }
      }
    }),
  );

  it.effect("admits a supervisor brain only on a harness that can serve the role", () =>
    Effect.gen(function* () {
      const instance = yield* fixture;
      const withSupervisor = (supervisor: Option.Option<BrainSpec>) =>
        configurationEntities(
          LoadedInstance.make({
            ...instance,
            config: UsineConfig.make({
              ...instance.config,
              settings: Settings.make({ ...instance.config.settings, supervisor }),
            }),
          }),
        );
      const brain = (harness: string, model: string) =>
        BrainSpec.make({
          harness: Harness.make(harness),
          model: ModelId.make(model),
          effort: Effort.make("low"),
        });
      const committed = (entities: ReadonlyArray<ConfigurationEntity>) =>
        commit(parser, Configuration.empty, zero, configurationDiff([], entities), metadata).pipe(
          Effect.result,
        );

      const unset = yield* Option.none<BrainSpec>().pipe(withSupervisor, committed);
      assert(Result.isSuccess(unset), "an instance without a supervisor brain is valid");
      expect(
        Option.flatMap(
          unset.success.configuration.instance,
          ({ config }) => config.settings.supervisor,
        ),
      ).toEqual(Option.none());

      const claude = yield* Option.some(brain("claude", "claude-sonnet-5-5")).pipe(
        withSupervisor,
        committed,
      );
      assert(Result.isSuccess(claude), "Claude Code serves the supervisor role");
      expect(
        Option.map(
          Option.flatMap(
            claude.success.configuration.instance,
            ({ config }) => config.settings.supervisor,
          ),
          ({ harness }) => harness,
        ),
      ).toEqual(Option.some("claude"));

      // Codex keeps its own tools on, which the supervisor's read-only container limits.
      const codex = yield* Option.some(brain("codex", "gpt-5.6-terra")).pipe(
        withSupervisor,
        committed,
      );
      assert(Result.isSuccess(codex), "Codex serves the supervisor role");

      // Every turn after the first reopens the saved session, so a harness that can't reopen one
      // is refused even when it serves every other requirement.
      const unresumable = withoutResume("claude");
      const [refused] = supervisorAdmissionProblems(
        UsineConfig.make({
          ...instance.config,
          settings: Settings.make({
            ...instance.config.settings,
            supervisor: Option.some(brain("claude", "claude-sonnet-5-5")),
          }),
        }),
        unresumable,
      );
      assert(refused !== undefined);
      expect(refused.message).toContain("claude cannot run as supervisor at orchestrator");
      expect(refused.message).toContain(`lacks resume-session (${NO_RESUME})`);
      expect(refused.details?.map(({ path }) => path)).toEqual([
        ["settings", "supervisor", "harness"],
      ]);
    }),
  );

  it.effect("lists, in catalog order, the supervisor harnesses that saving admits", () =>
    Effect.gen(function* () {
      const instance = yield* fixture;
      /** Returns whether saving admits a supervisor brain on `harness` with `harnesses`. */
      const saves = (harnesses: HarnessCatalog, harness: string) =>
        supervisorAdmissionProblems(
          UsineConfig.make({
            ...instance.config,
            settings: Settings.make({
              ...instance.config.settings,
              supervisor: Option.some(
                BrainSpec.make({
                  harness: Harness.make(harness),
                  model: ModelId.make("some-model"),
                  effort: Effort.make("low"),
                }),
              ),
            }),
          }),
          harnesses,
        ).length === 0;

      expect(supervisorHarnesses()).toEqual(["claude", "codex", "pi", "antigravity"]);
      for (const harnesses of [catalog, withoutResume("claude")]) {
        const listed = supervisorHarnesses(harnesses);
        expect(listed).toEqual(harnesses.ids.filter((harness) => saves(harnesses, harness)));
        expect(listed).not.toContain("opencode");
      }
      expect(supervisorHarnesses(withoutResume("claude"))).toEqual(["codex", "pi", "antigravity"]);
    }),
  );

  it.effect("ignores unordered entity positions and records worker-relative positions", () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* fixture;

      const original = configurationEntities(fixtureInstance);
      const workers = original.filter(({ key }) => key.kind === "worker");
      const other = original.filter(({ key }) => key.kind !== "worker");
      expect(configurationDiff(original, [...other.reverse(), ...workers])).toEqual([]);
      const changes = configurationDiff(original, [...other, ...workers.reverse()]);
      expect(changes.map(({ key, position }) => [key.key, position])).toEqual([
        ["worker:fallback", 0],
        ["worker:local", 1],
      ]);
      expect(changes.every(({ before, after }) => Equal.equals(before, after))).toBe(true);
    }),
  );

  it.effect("rejects a stale commit and collects invalid entities without changing the input", () =>
    Effect.gen(function* () {
      const changes = yield* initialChanges;
      const first = yield* commit(parser, Configuration.empty, zero, changes, metadata);
      const stale = yield* commit(parser, first.configuration, zero, [], metadata).pipe(
        Effect.flip,
      );
      expect(stale._tag).toBe("StaleRevision");
      const invalid = changes
        .filter(({ key }) => key.kind === "agent" || key.kind === "worker")
        .map((change) =>
          ConfigurationChange.make({
            ...change,
            before: change.after,
            after: Option.some({ invalid: true }),
          }),
        );
      const failure = yield* commit(
        parser,
        first.configuration,
        first.configuration.number,
        invalid,
        metadata,
      ).pipe(Effect.flip);
      expect(failure._tag).toBe("ConfigurationInvalid");
      if (failure._tag === "ConfigurationInvalid")
        expect(failure.problems.length).toBeGreaterThanOrEqual(2);
      expect(first.configuration.number).toBe(1);
      const worker = changes.find(({ key }) => key.kind === "worker");
      if (worker === undefined) return yield* Effect.die("fixture has no worker");
      const normalized = yield* commit(
        parser,
        first.configuration,
        first.configuration.number,
        [
          ConfigurationChange.make({
            key: worker.key,
            before: worker.after,
            after: Option.some({ name: "local", kind: "local" }),
          }),
        ],
        metadata,
      );
      expect(normalized.revision.changes).toEqual([]);
    }),
  );
});
