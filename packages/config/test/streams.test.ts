import { NodeFileSystem } from "@effect/platform-node";
import { assert, describe, expect, it } from "@effect/vitest";
import { makeExpressionEngine } from "@usine/expression/marcbachmann-cel";
import { Effect, FileSystem, Layer, Option, Schema } from "effect";
import { type ConfigFileError, InstancePath } from "../src/file.ts";
import { LoopFile } from "../src/loop.ts";
import { ConfigParser, formatLoop, makeConfigParser } from "../src/parser.ts";
import { makeStreamCatalog } from "../src/stream/catalog.ts";
import { acceptanceRoot } from "./support/acceptance.ts";
import { testParserLayer } from "./support/streams.ts";

describe("Streams", () => {
  const parse = (trigger: string, fields = "") =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      return yield* parser.parseLoopFile(
        InstancePath.make("loops/develop.md"),
        `---\ntrigger:\n${trigger}agent: developer\n${fields}---\nDevelop.`,
      );
    });
  const paths = (failure: ConfigFileError) => failure.details?.map(({ path }) => path);
  const encodedTrigger = (loop: LoopFile) =>
    Schema.encodeEffect(Schema.toCodecJson(LoopFile))(loop).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ trigger: Schema.Json }))),
      Effect.map(({ trigger }) => trigger),
    );

  it.effect("reads the old stream names of loop files and writes only the new ones", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const fs = yield* FileSystem.FileSystem;
      for (const [fixture, old, stream] of [
        ["start-dev", "on: issue\n", "github.issue"],
        ["act-on-findings", "on: pr\n", "github.pr"],
      ] as const) {
        const file = InstancePath.make(`loops/${fixture}.md`);
        const text = yield* fs.readFileString(`${acceptanceRoot}/${file}`);
        expect(text).toContain(old);
        const loop = yield* parser.parseLoopFile(file, text);
        expect(loop.trigger.on).toBe(stream);
        const renamed = yield* parser.parseLoopFile(file, text.replace(old, `on: ${stream}\n`));
        expect(renamed).toEqual(loop);
        const formatted = formatLoop(loop);
        expect(formatted).toContain(`  on: ${stream}\n`);
        expect(formatted).not.toContain(`  ${old}`);
        const reparsed = yield* parser.parseLoopFile(file, formatted);
        expect(reparsed).toEqual(loop);
        const encoded = yield* encodedTrigger(loop);
        expect(encoded).toMatchObject({ on: stream });
      }
    }).pipe(Effect.provide(Layer.merge(testParserLayer, NodeFileSystem.layer))),
  );

  it.effect("reads the old stream name of a stored loop and writes the new one", () =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const file = InstancePath.make("loops/develop.md");
      const loop = yield* parse("  on: github.issue\n  label: ready\n");
      const json = yield* Schema.encodeEffect(Schema.toCodecJson(LoopFile))(loop).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)),
      );
      expect(json.trigger).toEqual({ on: "github.issue", label: ["ready"] });
      const stored = { ...json, trigger: { on: "issue", label: ["ready"] } };
      const checked = yield* parser.checkLoopDraft(file, { value: stored }, Option.none());
      expect(checked.problems).toEqual([]);
      assert(Option.isSome(checked.loop));
      expect(checked.loop.value).toEqual(loop);
      const encoded = yield* encodedTrigger(checked.loop.value);
      expect(encoded).toEqual({
        on: "github.issue",
        label: ["ready"],
      });
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("fails a loop on a stream that isn't registered at trigger.on", () =>
    Effect.gen(function* () {
      const file = InstancePath.make("loops/triage.md");
      const source =
        "---\ntrigger:\n  on: sentry.issue\n  if: 'true'\nagent: developer\n---\nTriage.";
      const catalog = yield* makeStreamCatalog([]);
      const empty = makeConfigParser(makeExpressionEngine(), catalog);
      const unregistered = yield* empty.parseLoopFile(file, source).pipe(Effect.flip);
      expect(unregistered.stage).toBe("schema");
      expect(paths(unregistered)).toEqual([["trigger", "on"]]);
      expect(unregistered.message).toContain("sentry.issue isn't one, and no stream is registered");

      const parser = yield* ConfigParser;
      const listed = yield* parser.parseLoopFile(file, source).pipe(Effect.flip);
      expect(paths(listed)).toEqual([["trigger", "on"]]);
      expect(listed.message).toContain(
        "Expected a registered stream: github.issue, github.pr, schedule; sentry.issue isn't one",
      );
      const checked = yield* parser.checkLoopDraft(
        file,
        { value: { name: "triage", trigger: { on: "sentry.issue", if: "true" } } },
        Option.none(),
      );
      expect(Option.isNone(checked.loop)).toBe(true);
      expect(checked.problems.flatMap((problem) => paths(problem) ?? [])).toContainEqual([
        "trigger",
        "on",
      ]);
      expect(
        parser.unknownStream(file, { trigger: { on: "sentry.issue" } }).pipe(Option.isSome),
      ).toBe(true);
      expect(parser.unknownStream(file, { trigger: { on: "issue" } })).toEqual(Option.none());
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("decodes a trigger's settings with its stream's schema", () =>
    Effect.gen(function* () {
      const cron = yield* parse("  on: github.issue\n  if: 'true'\n  cron: '0 9 * * *'\n").pipe(
        Effect.flip,
      );
      expect(cron.stage).toBe("schema");
      expect(paths(cron)).toEqual([["trigger", "cron"]]);

      const schedule = yield* parse("  on: schedule\n  if: 'true'\n  cron: '0 9 * * *'\n");
      expect(schedule.trigger.settings).toEqual({ cron: "0 9 * * *", tz: "UTC" });
      expect(formatLoop(schedule)).toContain(
        'trigger:\n  on: schedule\n  if: "true"\n  cron: 0 9 * * *\n  tz: UTC\n',
      );
      const missing = yield* parse("  on: schedule\n  if: 'true'\n").pipe(Effect.flip);
      expect(paths(missing)).toEqual([["trigger", "cron"]]);
      const combined = yield* parse("  on: schedule\n", "item: shared\n").pipe(Effect.flip);
      expect(paths(combined)).toEqual([["trigger", "if"], ["trigger", "cron"], ["item"]]);
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("defaults item access to exclusive and accepts shared only on item streams", () =>
    Effect.gen(function* () {
      const trigger = "  on: github.issue\n  label: ready\n";
      expect((yield* parse(trigger)).item).toBe("exclusive");
      expect((yield* parse(trigger, "item: shared\n")).item).toBe("shared");
      const invalid = yield* parse(trigger, "item: other\n").pipe(Effect.flip);
      expect(paths(invalid)).toEqual([["item"]]);
      const tick = "  on: schedule\n  if: 'true'\n  cron: '0 9 * * *'\n";
      expect((yield* parse(tick)).item).toBeUndefined();
      for (const mode of ["shared", "exclusive"]) {
        const error = yield* parse(tick, `item: ${mode}\n`).pipe(Effect.flip);
        expect(paths(error)).toEqual([["item"]]);
        expect(error.message).toContain("Expected no `item` on a schedule loop");
      }
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("reads backfill on an item stream and refuses it on a schedule", () =>
    Effect.gen(function* () {
      const issue = yield* parse("  on: github.issue\n  label: ready\n  backfill: false\n");
      expect(issue.trigger.backfill).toBe(false);
      const encoded = yield* encodedTrigger(issue);
      expect(encoded).toEqual({
        on: "github.issue",
        label: ["ready"],
        backfill: false,
      });
      const unset = yield* parse("  on: github.issue\n  label: ready\n");
      expect(unset.trigger.backfill).toBe(undefined);
      const schedule = yield* parse(
        "  on: schedule\n  if: 'true'\n  cron: '0 9 * * *'\n  backfill: true\n",
      ).pipe(Effect.flip);
      expect(paths(schedule)).toEqual([["trigger", "backfill"]]);
      expect(schedule.message).toContain("Expected no `backfill` on a schedule loop");
    }).pipe(Effect.provide(testParserLayer)),
  );

  it.effect("requires an if condition on a stream whose condition is required", () =>
    Effect.gen(function* () {
      const failure = yield* parse("  on: schedule\n  cron: '0 9 * * *'\n").pipe(Effect.flip);
      expect(paths(failure)).toEqual([["trigger", "if"]]);
      expect(failure.message).toContain(
        "Expected an `if` condition, which a schedule loop requires",
      );
    }).pipe(Effect.provide(testParserLayer)),
  );
});
