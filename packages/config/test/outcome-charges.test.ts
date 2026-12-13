import { assert, expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { InstancePath } from "../src/file.ts";
import { loopOutcomes } from "../src/loop.ts";
import { ConfigParser, formatLoop } from "../src/parser.ts";
import { testParserLayer } from "./support/streams.ts";

it.effect.each(["outcomes", "labels.outcomes"] as const)(
  "%s keeps refunds across edits, charges by default and reports invalid charge values at their path",
  (location) =>
    Effect.gen(function* () {
      const parser = yield* ConfigParser;
      const file = InstancePath.make("loops/review-pr.md");
      const parse = (charge: string) =>
        parser.parseLoopFile(
          file,
          `---
trigger:
  on: github.pr
  if: 'true'
agent: reviewer
${location === "outcomes" ? "outcomes:" : "labels:\n  outcomes:"}
    passed:
      when: Passed.
    head-moved:
      when: The head moved.
      charge: ${charge}
---
Review the item.`,
        );
      const configured = yield* parse("false");
      const edited = yield* parser.parseLoopFile(file, formatLoop(configured));
      const outcomes = loopOutcomes(edited);
      assert(Option.isSome(outcomes));
      expect(outcomes.value["head-moved"]?.charge).toBe(false);
      expect(outcomes.value["passed"]?.charge).toBe(true);
      const failure = yield* parse('"no"').pipe(Effect.flip);
      expect(failure.message).toContain("boolean");
      expect(failure.details?.map(({ path }) => path)).toContainEqual([
        ...location.split("."),
        "head-moved",
        "charge",
      ]);
    }).pipe(Effect.provide(testParserLayer)),
);
