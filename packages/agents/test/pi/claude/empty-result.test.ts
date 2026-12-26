import { assert, it } from "@effect/vitest";
import { Effect, Layer, type Schema } from "effect";
import { ClaudeSdk } from "../../../src/harness/claude/claude.ts";
import { ChildBackend, ChildRequest } from "../../../src/runtime.ts";
import { claudeChild, request, scripted } from "./fixture.ts";

const notification = { num_turns: 0, origin: { kind: "task-notification" } };

/** Launches a child, held if `held`, whose Claude Code sends `results`, and returns its result. */
const childResult = (results: ReadonlyArray<Readonly<Record<string, Schema.Json>>>, held = false) =>
  Effect.gen(function* () {
    const session = yield* (yield* ChildBackend).launch(ChildRequest.make({ ...request(), held }));
    return yield* session.result;
  }).pipe(
    Effect.provide(
      claudeChild.pipe(
        Layer.provideMerge(
          Layer.succeed(ClaudeSdk)({
            open: () =>
              scripted(
                results.map((fields) => ({ type: "result", subtype: "success", ...fields })),
              ),
          }),
        ),
      ),
    ),
    Effect.scoped,
  );

it.effect.each([
  { result: "a turn with an empty result", fields: { result: "", num_turns: 3 } },
  {
    result: "a notification's turn with a blank result",
    fields: { result: " \n", ...notification, num_turns: 1 },
  },
  {
    result: "an empty result without a turn that the user's message started",
    fields: { result: "", num_turns: 0, origin: { kind: "human" } },
  },
  {
    result: "an empty result without a turn or an origin",
    fields: { result: "", num_turns: 0, origin: null },
  },
  { result: "an empty result under a Hold", fields: { result: "" }, held: true },
])("fails a session that ends on $result", ({ fields, held }) =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(childResult([fields], held));
    assert.strictEqual(failure._tag, "AgentResultError");
    assert.strictEqual(failure.message, "The agent session ended without an answer");
  }),
);

it.effect("fails a session on a notification's failed result", () =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(
      childResult([{ ...notification, subtype: "error_during_execution" }]),
    );
    assert.strictEqual(failure._tag, "AgentResultError");
    assert.notInclude(failure.message, "without an answer");
  }),
);

it.effect("returns the text of an API error that a notification reports", () =>
  Effect.gen(function* () {
    const { message } = yield* childResult([
      { ...notification, is_error: true, result: "API Error: 400 invalid request" },
    ]);
    assert.strictEqual(message, "API Error: 400 invalid request");
  }),
);

it.effect("runs the queued user turns after an empty result", () =>
  Effect.gen(function* () {
    const { message } = yield* childResult([
      { result: "", num_turns: 1, queued_turn_count: 1 },
      { result: "Ran the linter.", num_turns: 1, queued_turn_count: 0 },
    ]);
    assert.strictEqual(message, "Ran the linter.");
  }),
);
