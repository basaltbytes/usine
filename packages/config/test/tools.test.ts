import { assert, it } from "@effect/vitest";
import { ToolName } from "@usine/core/tool";
import { makeExpressionEngine } from "@usine/expression/marcbachmann-cel";
import type { ToolSpec } from "@usine/plugin/tool";
import { Effect, Option, Schema, Struct } from "effect";
import { InstancePath } from "../src/file.ts";
import { LoopFile } from "../src/loop.ts";
import { formatLoop, makeConfigParser } from "../src/parser.ts";
import { testStreamCatalog } from "./support/streams.ts";

const read: ToolSpec = {
  name: ToolName.make("test.read"),
  parameters: Schema.JsonObject,
  result: Schema.Json,
  acts: false,
  streams: "any",
  bounds: Option.none(),
  description: "Read an issue",
};
const parser = makeConfigParser(makeExpressionEngine(), testStreamCatalog, undefined, undefined, [
  read,
  { ...read, name: ToolName.make("test.other"), streams: [] },
  {
    ...read,
    name: ToolName.make("test.act"),
    acts: true,
    bounds: Option.some(Schema.Struct({ projects: Schema.Array(Schema.String) })),
  },
]);
const file = InstancePath.make("loops/test.md");
const source = (fields: string) => `---
trigger: { on: github.issue, if: "true" }
agent: developer
${fields}
---
Work.
`;
const parse = (fields: string) => parser.parseLoopFile(file, source(fields));

it.effect.each([
  ["test.unknown", 0],
  ["test.other", 0],
  ["test.read, test.read", 1],
  ["{ use: test.read, with: {} }", 0, "with"],
  ["test.act", 0],
  ["{ use: test.act, with: { projects: 1 } }", 0, "with"],
  ["{ use: test.act, with: { projects: [a], projets: [b] } }", 0, "with"],
] as const)("rejects %s at the tool entry", ([tools, ...path]) =>
  Effect.gen(function* () {
    const fields = `tools: [${tools}]`;
    const error = yield* Effect.flip(parse(fields));
    const draft = yield* parser.checkLoopDraft(file, { text: source(fields) }, Option.none());
    assert.deepEqual(draft.problems[0]?.details?.[0]?.path, ["tools", ...path]);
    assert.deepEqual(error.details?.[0]?.path, ["tools", ...path]);
  }),
);

it.effect("preserves authored tool entries and defaults stored loops", () =>
  Effect.gen(function* () {
    const loop = yield* parse(
      "tools: [test.read, { use: test.act, with: { projects: [a] } }]\ntool_budget: 3",
    );
    const formatted = formatLoop(loop);
    assert.include(formatted, "tool_budget: 3");
    assert.deepEqual((yield* parser.parseLoopFile(file, formatted)).tools, loop.tools);
    const stored = Schema.toCodecJson(LoopFile);
    const value = yield* Schema.encodeEffect(stored)(loop);
    assert.isTrue(Schema.is(Schema.JsonObject)(value));
    if (!Schema.is(Schema.JsonObject)(value)) return;
    const old = yield* Schema.decodeEffect(stored)(Struct.omit(value, ["tools", "toolBudget"]));
    assert.deepEqual(old.tools, []);
    assert.equal(old.toolBudget, 200);
    assert.isTrue(
      Option.isSome(
        makeConfigParser(makeExpressionEngine(), testStreamCatalog).invalidEffects(file, loop, {}),
      ),
    );
    yield* Effect.flip(parse("tool_budget: 0"));
  }),
);
