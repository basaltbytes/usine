import { assert, expect, it } from "@effect/vitest";
import { ProjectId } from "@usine/core/project";
import { StreamName } from "@usine/core/plugin";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { Effect, Option, Schema } from "effect";
import {
  Configuration,
  ConfigurationChange,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevision,
  commit,
  projectChanges,
} from "../../src/configuration/store.ts";
import { validateConfigurationForm } from "../../src/configuration/forms.ts";
import { UsineConfig } from "../../src/factory.ts";
import { InstancePath } from "../../src/file.ts";
import { makeConfigParser } from "../../src/parser.ts";
import { makeStreamCatalog } from "../../src/stream/catalog.ts";
import { writeYaml } from "../../src/yaml/writer.ts";
import { testStreams } from "../support/streams.ts";
import { fixture, initialChanges, metadata, parser, zero } from "./support.ts";

const rule = {
  name: "ready",
  scope: { _tag: "Instance" },
  selector: { tags: ["app"] },
  trigger: { on: "pr", if: "item.number > 0" },
  instruction: "Summarize the review.",
};
const key = ConfigurationEntityKey.make({
  kind: "rule",
  identifier: ConfigurationEntityId.make(rule.name),
});
const addRule = (value: typeof rule & { paused?: boolean }) =>
  ConfigurationChange.make({
    key: ConfigurationEntityKey.make({
      kind: "rule",
      identifier: ConfigurationEntityId.make(value.name),
    }),
    before: Option.none(),
    after: Option.some(value),
  });

it.effect(
  "starts with no rules or daily limit when constructing or loading an older instance",
  () =>
    Effect.gen(function* () {
      const { config } = yield* fixture;
      const { rules, ...legacy } = config;
      expect(rules).toEqual([]);
      expect(UsineConfig.make(legacy).rules).toEqual([]);
      expect(config.settings.supervisorEventTurnsPerDay).toEqual(Option.none());
    }),
);

it.effect("rejects a stored rule saver without a posting credential", () =>
  Effect.gen(function* () {
    const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(ConfigurationRevision));
    const revision = {
      number: 1,
      time: "2026-10-28T12:00:00Z",
      actor: { _tag: "None" },
      message: { _tag: "None" },
      changes: [],
    };
    yield* decode(revision);
    const error = yield* Effect.flip(
      decode({ ...revision, saver: { member: { id: 1, login: "ada" } } }),
    );
    expect(error.message).toContain("credential");
  }),
);

it.effect("requires a separate revision to resume each new rule, including in a batch", () =>
  Effect.gen(function* () {
    const changes = yield* initialChanges;
    const second = { ...rule, name: "failed" };
    const rejected = yield* Effect.flip(
      commit(
        parser,
        Configuration.empty,
        zero,
        [...changes, addRule(rule), addRule({ ...second, paused: false })],
        metadata,
      ),
    );
    assert(rejected._tag === "ConfigurationInvalid");
    expect(rejected.problems).toMatchObject([
      { file: "rule:failed", message: expect.stringContaining("paused") },
    ]);
    const saved = yield* commit(
      parser,
      Configuration.empty,
      zero,
      [...changes, addRule(rule)],
      metadata,
    );
    const before =
      saved.revision.changes.find((change) => change.key.key === key.key)?.after ?? Option.none();
    expect(Option.getOrNull(before)).toMatchObject({
      paused: true,
      max_cycles: 3,
      trigger: { on: "github.pr" },
    });
    const resumed = yield* commit(
      parser,
      saved.configuration,
      saved.revision.number,
      [
        ConfigurationChange.make({ key, before, after: Option.some({ ...rule, paused: false }) }),
        addRule(second),
        ConfigurationChange.make({
          key: ConfigurationEntityKey.make({ kind: "worker", identifier: key.identifier }),
          before: Option.none(),
          after: Option.some({ name: rule.name, kind: "local" }),
        }),
      ],
      metadata,
    );
    expect(
      Option.getOrNull(resumed.configuration.instance)?.config.rules.map(({ paused }) => paused),
    ).toEqual([false, true]);
  }),
);

it.effect("reports a bad CEL condition on the rule's trigger in the editor", () =>
  Effect.gen(function* () {
    const expression = "item.unknown > 0";
    const invalid = addRule({ ...rule, trigger: { on: "pr", if: expression } });
    const rejected = yield* Effect.flip(
      commit(parser, Configuration.empty, zero, [...(yield* initialChanges), invalid], metadata),
    );
    assert(rejected._tag === "ConfigurationInvalid");
    expect(rejected.problems).toMatchObject([
      {
        file: "rule:ready",
        stage: "expression",
        expression: Option.some(expression),
        details: [{ path: ["trigger", "if"], expression }],
      },
    ]);
  }),
);

it.effect("rejects loop-only options and missing conditions in the supervisor form", () =>
  Effect.gen(function* () {
    for (const trigger of [
      { on: "pr" },
      { ...rule.trigger, label: ["ready"] },
      { ...rule.trigger, without: ["blocked"] },
      { ...rule.trigger, backfill: false },
      { ...rule.trigger, cron: "0 9 * * *" },
    ]) {
      const error = yield* Effect.flip(validateConfigurationForm(key, { ...rule, trigger }));
      expect(error.details).toMatchObject([
        { path: ["trigger"], message: expect.stringContaining("on and if") },
      ]);
    }
    const error = yield* Effect.flip(
      validateConfigurationForm(key, { ...rule, name: " ", instruction: " " }),
    );
    expect(error.details).toMatchObject([
      { path: ["name"], message: expect.stringContaining("name") },
      { path: ["instruction"], message: expect.stringContaining("instruction") },
    ]);
  }),
);

const file = InstancePath.make("usine.yaml");

it.effect("rejects unknown streams, streams without an item, and streams requiring settings", () =>
  Effect.gen(function* () {
    const item = testStreams.find(({ name }) => name === "github.pr");
    assert(item !== undefined);
    const streams = yield* makeStreamCatalog([
      { ...item, name: StreamName.make("test.tick"), subject: "none" },
      {
        ...item,
        name: StreamName.make("test.filtered"),
        settings: Schema.Struct({ filter: Schema.String }),
      },
    ]);
    const engine = yield* ExpressionEngine;
    const custom = makeConfigParser(engine, streams);
    for (const on of ["test.missing", "test.tick", "test.filtered"]) {
      const invalid = { ...rule, trigger: { on, if: "true" } };
      const error = yield* Effect.flip(
        custom.parseUsineYaml(file, writeYaml({ version: 1, repos: [], rules: [invalid] })),
      );
      expect(error.stage).toBe("schema");
      expect(error.details).toMatchObject([
        { path: ["rules", 0, "trigger", "on"], message: expect.stringContaining(on) },
      ]);
    }
  }).pipe(Effect.provide(MarcbachmannCelLayer)),
);

it.effect(
  "keeps project rules in their project's history and rejects duplicate names and missing projects",
  () =>
    Effect.gen(function* () {
      const scoped = { ...rule, name: "review", scope: { _tag: "Project", project: "app" } };
      const parse = (rules: ReadonlyArray<Schema.JsonObject>) =>
        parser.parseUsineYaml(
          file,
          writeYaml({
            version: 2,
            repos: [{ name: "acme/app" }, { name: "acme/docs" }],
            projects: [
              { id: "app", name: "App", repositories: ["acme/app"] },
              { id: "docs", name: "Docs", repositories: ["acme/docs"] },
            ],
            settings: { supervisor_event_turns_per_day: 4 },
            rules,
          }),
        );
      const config = yield* parse([rule, scoped]);
      expect(config.settings.supervisorEventTurnsPerDay).toEqual(Option.some(4));
      const changes = [addRule(rule), addRule(scoped)];
      expect(projectChanges(changes, ProjectId.make("app"), [])).toEqual([changes[1]]);
      expect(projectChanges(changes, ProjectId.make("docs"), [])).toEqual([]);
      for (const invalid of [
        { ...scoped, name: rule.name },
        { ...scoped, scope: { _tag: "Project", project: "missing" } },
      ]) {
        const error = yield* Effect.flip(parse([rule, invalid]));
        expect(error.message).toContain("unique names and existing projects");
      }
    }),
);
