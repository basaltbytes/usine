// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { Effort } from "@usine/core/agent/brain";
import { Effect, Layer, Schema } from "effect";
import { ClaudeSdk, claudeRuntime, claudeSdkLive } from "../../../src/harness/claude/claude.ts";
import { ChildBackend, UnknownModelError } from "../../../src/runtime.ts";
import { runCompletion } from "../../replay/completion.ts";
import { claudeChild, request, scripted, workerCommands } from "./fixture.ts";

/** Returns the arguments of `args` that select the effort, thinking, or the option `fast`. */
const optionArguments = (args: ReadonlyArray<string>) =>
  args.filter((arg) => /^--(?:effort|thinking)\b|fast/iu.test(arg));

it.effect("rejects an unknown model through the typed channel before sending the prompt", () => {
  let closed = false;
  const sdk = Layer.succeed(ClaudeSdk)({
    open: () => ({
      ...scripted([], [{ value: "haiku", resolvedModel: "claude-haiku-4-5" }]),
      close: () => {
        closed = true;
      },
    }),
  });

  return Effect.gen(function* () {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const backend = yield* ChildBackend;
        const error = yield* Effect.flip(backend.launch(request("claude-never-existed")));
        const matchesError = Schema.is(UnknownModelError)(error);
        assert(matchesError);
        assert.strictEqual(error.model, "claude-never-existed");
      }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk)))),
    );
    assert.strictEqual(closed, true);
  });
});

const effortFlags: ReadonlyArray<readonly [effort: string | undefined, flags: Array<string>]> = [
  ["persistent", ["--thinking=adaptive", "--effort=persistent"]],
  ["minimal", ["--thinking=adaptive", "--effort=minimal"]],
  ["off", ["--thinking=disabled"]],
  [undefined, []],
];

// Catches an adapter that takes another option of the brain for its effort, or sends it to Claude Code,
// and an unset effort that replaces the default of Claude Code.
it.live.each(effortFlags)(
  "starts Claude Code for a session and a completion on the effort %s with %s",
  ([effort, expected]) => {
    const spawned: Array<ReadonlyArray<string>> = [];
    // The Agent SDK builds the command line, and the test stops it before the process starts.
    const sdk = Layer.effect(
      ClaudeSdk,
      Effect.map(ClaudeSdk, ({ open }) => ({
        open: (input, options, tools) =>
          open(
            input,
            {
              ...options,
              spawnClaudeCodeProcess: ({ args }) => {
                spawned.push(args);
                throw new Error("The test starts no Claude Code");
              },
            },
            tools,
          ),
      })),
    ).pipe(Layer.provide(claudeSdkLive));
    const child = request("claude-sonnet-4-6", {
      options: { ...(effort === undefined ? {} : { effort: Effort.make(effort) }), fast: true },
    });
    return Effect.gen(function* () {
      const backend = yield* ChildBackend;
      yield* Effect.exit(backend.launch(child));
      const runtime = yield* claudeRuntime;
      yield* runCompletion("claude", "structured-result", runtime, child, {
        placement: "local",
        credential: "host-login",
      }).pipe(Effect.exit);
      assert.deepStrictEqual(spawned.map(optionArguments), [expected, expected]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        claudeChild.pipe(
          Layer.provideMerge(sdk),
          Layer.provideMerge(workerCommands(0).layer),
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );
  },
);
