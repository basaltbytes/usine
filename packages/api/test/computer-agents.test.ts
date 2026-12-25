import { assert, it } from "@effect/vitest";
import { HarnessReports } from "@usine/core/computer";
import { Effect, Option, Schema } from "effect";
import { agentRefusal, agentView, computerAvailability } from "../src/computer/agents.ts";
import { ComputerView } from "../src/computer/computer.ts";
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

// Catches a client that takes a computer whose agents contradict themselves.
it.effect("refuses the agents that no computer can report", () =>
  Effect.gen(function* () {
    const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(ComputerView));
    const agent = {
      harness: "codex",
      found: true,
      version: "0.177.1",
      minimumVersion: "0.160.0",
      meetsMinimum: true,
      signedIn: true,
      signIn: "ChatGPT Plus",
      problem: null,
      models: [{ id: "gpt-5.5", label: "GPT-5.5" }],
      available: true,
      line: "Codex · ChatGPT Plus",
    };
    const view = (harnesses: ReadonlyArray<unknown>) => ({
      id: "laptop",
      name: "Laptop",
      connected: true,
      lastSeen: "2026-12-25T00:00:00.000Z",
      available: true,
      line: "Codex · ChatGPT Plus",
      harnesses,
    });
    const most = yield* decode(view(Array.from({ length: 8 }, () => agent)));
    assert.lengthOf(most.harnesses, 8);
    yield* Effect.flip(decode(view(Array.from({ length: 9 }, () => agent))));
    for (const contradiction of [
      { found: false },
      { signIn: null },
      { problem: "Sign in with a plan" },
    ])
      yield* Effect.flip(decode(view([{ ...agent, ...contradiction }])));
  }),
);
