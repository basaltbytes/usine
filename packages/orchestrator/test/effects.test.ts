import { assert, it } from "@effect/vitest";
import { ConfigParser } from "@usine/config/parser";
import { declaredLabelNames, LoopFile, loopOutcomes } from "@usine/config/loop";
import { InstancePath } from "@usine/core/configuration";
import { GitHubLabelName } from "@usine/core/label";
import { gitHubPlugin } from "@usine/plugin-github";
import { schedulePlugin } from "@usine/plugin-schedule";
import sentry from "@usine/plugin-sentry";
import { webhookPlugin } from "@usine/plugin-webhook";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { Effect, Layer, Option, Schema } from "effect";
import { configurationCodeHost } from "../src/credentials.ts";
import { withGeneratedInstructions } from "../src/trigger-submission.ts";
import { bundledRegistry } from "./support/registry.ts";
import { celWithStreams } from "./support/streams.ts";

const parserLayer = ConfigParser.layer.pipe(
  Layer.provide(bundledRegistry([gitHubPlugin, webhookPlugin])),
  Layer.provide(celWithStreams),
);
const path = InstancePath.make("loops/start-dev.md");
const source = (fields: string) => `---
trigger: { on: github.issue, if: 'true' }
agent: developer
${fields}
---
Implement.`;
it.effect("validates selectors and plugin arguments at the declaration path", () =>
  Effect.gen(function* () {
    const parser = yield* ConfigParser;
    for (const [fields, expected] of [
      ["effects: [{use: missing.plugin, on: [failed], with: {}}]", ["effects", 0, "use"]],
      ["effects: [{use: github.labels, on: [outcome.invalid], with: {}}]", ["effects", 0, "on", 0]],
      ["effects: [{use: github.labels, on: [ci_green], with: {}}]", ["effects", 0, "on", 0]],
      [
        "effects: [{use: github.labels, on: [failed], with: {target: pull_request}}]",
        ["effects", 0, "with", "target"],
      ],
      [
        "effects: [{use: webhook.post, on: [failed], with: {endpoint: ops, url: 'https://other.invalid'}}]",
        ["effects", 0, "with", "url"],
      ],
      ...["{{ item.titel }}", "unclosed {{", "{{ run.handoff.fixRun }}"].map(
        (text) =>
          [
            `effects: [{use: webhook.post, on: [failed], with: {endpoint: ops, body: {messages: ['${text}']}}}]`,
            ["effects", 0, "with", "body", "messages", 0],
          ] as const,
      ),
      ["outcomes: {real: {when: Yes}}\nlabels: {outcomes: {real: {when: Yes}}}", ["outcomes"]],
    ] as const) {
      const failure = yield* Effect.flip(parser.parseLoopFile(path, source(fields)));
      const draft = yield* parser.checkLoopDraft(path, { text: source(fields) }, Option.none());
      assert.deepInclude(
        draft.problems.flatMap((problem) => problem.details?.map(({ path }) => path) ?? []),
        expected,
      );
      assert.deepStrictEqual(failure.details?.[0]?.path, expected, failure.message);
    }
    yield* parser.parseLoopFile(
      path,
      source(
        "effects: [{use: webhook.post, on: [handed_off], with: {endpoint: ops, body: {text: '{{ run.handoff.fixRun }} {{ item.title }}'}}}]",
      ),
    );
    const loop = yield* parser.parseLoopFile(
      path,
      source("effects: [{use: webhook.post, on: [failed], with: {endpoint: ops}}]"),
    );
    const invalid = parser.invalidEffects(path, loop, {});
    assert(Option.isSome(invalid));
    assert.deepStrictEqual(invalid.value.details?.[0]?.path, ["effects", 0, "with", "endpoint"]);
    assert.isTrue(
      Option.isNone(
        parser.invalidEffects(path, loop, {
          webhook: { endpoints: { ops: { url: "https://example.org" } } },
        }),
      ),
    );
  }).pipe(Effect.provide(parserLayer)),
);

it.effect("reads older loops with no effects and lists outcomes without requiring labels", () =>
  Effect.gen(function* () {
    const parser = yield* ConfigParser;
    const loop = yield* parser.parseLoopFile(
      path,
      source("outcomes: {real: {when: Defect}, noise: {when: No change}}"),
    );
    assert.deepStrictEqual(
      Option.map(loopOutcomes(loop), Object.keys),
      Option.some(["real", "noise"]),
    );
    assert.include(withGeneratedInstructions("Task", loop).task, "Defect");
    const codec = Schema.toCodecJson(LoopFile);
    const encoded = yield* Schema.encodeEffect(codec)(loop);
    const {
      effects: _effects,
      outcomes: _outcomes,
      ...old
    } = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(encoded);
    const decoded = yield* Schema.decodeEffect(codec)(old);
    assert.deepStrictEqual(decoded.effects, []);
    assert.isTrue(Option.isNone(decoded.outcomes));
  }).pipe(Effect.provide(parserLayer)),
);

const labelParserLayer = ConfigParser.layer.pipe(
  Layer.provide(bundledRegistry([gitHubPlugin, schedulePlugin, sentry])),
  Layer.provideMerge(MarcbachmannCelLayer),
  Layer.provide(configurationCodeHost),
);
const triggers = {
  "github.issue": "trigger: { on: github.issue, if: 'true' }",
  "github.pr": "trigger: { on: github.pr, if: 'true' }",
  schedule:
    "trigger: { on: schedule, if: 'true', cron: '0 3 * * *', tz: UTC }\nrepository: acme/api",
  "sentry.issue": "trigger: { on: sentry.issue, if: 'true' }\nrepository: acme/api",
};
const labelLoop = (stream: keyof typeof triggers, on: string, args: string) => `---
${triggers[stream]}
agent: developer
outcomes: { real: { when: Defect } }
effects: [{ use: github.labels, on: [${on}], with: ${args} }]
---
Triage.`;

it.effect("accepts opened_issue at an outcome on every stream and reads its labels", () =>
  Effect.gen(function* () {
    const parser = yield* ConfigParser;
    for (const stream of ["github.issue", "github.pr", "schedule", "sentry.issue"] as const)
      for (const moment of ["outcome", "outcome.real"]) {
        const loop = yield* parser.parseLoopFile(
          path,
          labelLoop(stream, moment, "{ target: opened_issue, add: [ready-for-agent] }"),
        );
        assert.deepStrictEqual(declaredLabelNames(loop.labels, loop.effects), [
          GitHubLabelName.make("ready-for-agent"),
        ]);
      }
  }).pipe(Effect.provide(labelParserLayer)),
);

it.effect("refuses a label target that the loop's stream or moment can't have", () =>
  Effect.gen(function* () {
    const parser = yield* ConfigParser;
    const unavailable = (moment: string) =>
      `The target opened_issue isn't available at ${moment}. Use it at outcome or outcome.<name>`;
    const opened = "{ target: opened_issue, add: [ready-for-agent] }";
    for (const [stream, on, args, key, message] of [
      ["sentry.issue", "start", opened, "target", unavailable("start")],
      ["sentry.issue", "outcome.real, succeeded", opened, "target", unavailable("succeeded")],
      ["github.issue", "failed", opened, "target", unavailable("failed")],
      [
        "sentry.issue",
        "outcome.real",
        "{ target: opened_issue, remove: [triage] }",
        "remove",
        "The target opened_issue can't remove labels, because the issue is new",
      ],
      [
        "sentry.issue",
        "outcome.real",
        "{ target: item, add: [ready-for-agent] }",
        "target",
        "github.labels does not support sentry.issue",
      ],
    ] as const) {
      const failure = yield* Effect.flip(parser.parseLoopFile(path, labelLoop(stream, on, args)));
      assert.deepStrictEqual(failure.details, [{ path: ["effects", 0, "with", key], message }]);
    }
  }).pipe(Effect.provide(labelParserLayer)),
);
