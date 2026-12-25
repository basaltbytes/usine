import { assert, it } from "@effect/vitest";
import { HarnessReports } from "@usine/core/computer";
import { Effect, Option, Schema } from "effect";
import { agentRefusal, agentView, computerAvailability } from "../src/computer/agents.ts";
import cases from "./fixtures/computer-sentences.json" with { type: "json" };

const decodeReports = Schema.decodeUnknownEffect(HarnessReports);

// Catches an agent that shows its sign-in as if it could run, such as one without models.
it.effect.each(cases.computers)(
  "says '$line' about a computer",
  ({ connected, harnesses, line, available }) =>
    Effect.gen(function* () {
      const reports = yield* decodeReports(harnesses);
      assert.deepStrictEqual(computerAvailability(connected, reports), { line, available });
      for (const report of reports)
        assert.strictEqual(agentView(report).available, Option.isNone(agentRefusal(report)));
    }),
);
