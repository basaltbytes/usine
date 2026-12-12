// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Effect, Layer, Sink, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import {
  boundedLines,
  DROPPED_LINE_HEAD_BYTES,
  MAX_PROTOCOL_LINE_BYTES,
} from "../../src/child-host/lines.ts";
import { startChildProcess } from "../../src/child-host/node.ts";
import { scriptedCommand, scriptedTarget } from "./scripted-owner.ts";

const encoder = new TextEncoder();
const MIB = 1024 ** 2;
const LIMIT = 2 * DROPPED_LINE_HEAD_BYTES;

/** Returns `length` ASCII letters, so that each prefix of the text is distinct. */
const letters = (length: number): string =>
  Array.from({ length }, (_, index) => String.fromCharCode(97 + (index % 26))).join("");

/** Splits `text` into chunks of `size` bytes, regardless of line boundaries. */
const chunked = (text: string, size: number): Array<Uint8Array> => {
  const bytes = encoder.encode(text);
  return Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) =>
    bytes.subarray(index * size, (index + 1) * size),
  );
};

/** Returns a line of exactly `sizeBytes` ASCII bytes, padded with `A` between `before` and `after`. */
const paddedLine = (before: string, after: string, sizeBytes: number): string =>
  `${before}${"A".repeat(sizeBytes - before.length - after.length)}${after}`;

const dropped = (line: string, sizeBytes = line.length) => ({
  sizeBytes,
  head: line.slice(0, DROPPED_LINE_HEAD_BYTES),
});

describe("bounded protocol lines", () => {
  it.effect("decodes split UTF-8, CRLF, and a final line at the byte limit", () =>
    Effect.gen(function* () {
      const prefix = encoder.encode("λ\r\nnext\n");
      const lines = yield* boundedLines(
        Stream.make(
          prefix.subarray(0, 1),
          prefix.subarray(1),
          encoder.encode("x".repeat(MAX_PROTOCOL_LINE_BYTES)),
        ),
        () => "oversized",
      ).pipe(Stream.runCollect);
      assert.deepStrictEqual(lines, ["λ", "next", "x".repeat(MAX_PROTOCOL_LINE_BYTES)]);
    }),
  );

  it.effect("leaves a partial owner frame for replay after a transport disconnect", () =>
    Effect.gen(function* () {
      const lines = yield* boundedLines(
        Stream.make(encoder.encode('complete\n{"offset":')),
        () => "oversized",
        "discard",
      ).pipe(Stream.runCollect);
      assert.deepStrictEqual(lines, ["complete"]);
    }),
  );

  it.effect("drops a line that passes the limit across chunk boundaries", () =>
    Effect.gen(function* () {
      const crossed = letters(3000);
      const early = letters(2600).toUpperCase();
      const lines = yield* boundedLines(
        Stream.make(
          ...chunked(crossed, 700),
          encoder.encode(`\n${early.slice(0, 500)}`),
          encoder.encode(`${early.slice(500)}\nnext\n`),
        ),
        "drop",
        "discard",
        LIMIT,
      ).pipe(Stream.runCollect);
      assert.deepStrictEqual(lines, [dropped(crossed), dropped(early), "next"]);
    }),
  );

  it.effect("keeps a line that ends exactly at the limit and drops one byte more", () =>
    Effect.gen(function* () {
      const atLimit = "x".repeat(LIMIT);
      const overLimit = "y".repeat(LIMIT + 1);
      const lines = yield* boundedLines(
        Stream.make(encoder.encode(`${atLimit}\n${overLimit}\n`)),
        "drop",
        "discard",
        LIMIT,
      ).pipe(Stream.runCollect);
      assert.deepStrictEqual(lines, [atLimit, dropped(overLimit)]);
    }),
  );

  it.effect("keeps a head of limitBytes when the limit is below the head size", () =>
    Effect.gen(function* () {
      const long = letters(300);
      const lines = yield* boundedLines(
        Stream.make(...chunked(`${long}\nb\n`, 64)),
        "drop",
        "discard",
        100,
      ).pipe(Stream.runCollect);
      assert.deepStrictEqual(lines, [{ sizeBytes: 300, head: long.slice(0, 100) }, "b"]);
    }),
  );

  it.effect("continues with the line after a dropped one", () =>
    Effect.gen(function* () {
      const long = "z".repeat(5000);
      const unfinished = "w".repeat(4000);
      const source = Stream.make(encoder.encode(`${long}\r\nvalid\r\n${unfinished}`));
      const emitted = yield* boundedLines(source, "drop", "emit", LIMIT).pipe(Stream.runCollect);
      assert.deepStrictEqual(emitted, [dropped(long, 5001), "valid", dropped(unfinished)]);
      const discarded = yield* boundedLines(source, "drop", "discard", LIMIT).pipe(
        Stream.runCollect,
      );
      assert.deepStrictEqual(discarded, [dropped(long, 5001), "valid"]);
    }),
  );

  it.effect("reads the events after a recorded-size tool_execution_end of an image read", () =>
    Effect.gen(function* () {
      // Sizes from docs/research/pi-rpc-adapter.md, for a read of a 3,355,433-byte PNG.
      const toolEnd = paddedLine(
        '{"type":"tool_execution_end","toolCallId":"call_01JZ8Q7W5V3X9K2M4N6P8R0T1Y|fc_68a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5","toolName":"read","result":{"content":[{"type":"image","mimeType":"image/png","data":"',
        '"}]},"isError":false}',
        Math.round(8.53 * MIB),
      );
      const toolResult = (type: string) =>
        paddedLine(
          `{"type":"${type}","message":{"role":"toolResult","toolCallId":"call_01JZ8Q7W5V3X9K2M4N6P8R0T1Y","content":[{"type":"image","data":"`,
          '"}]}}',
          Math.round(4.27 * MIB),
        );
      const after = [
        '{"type":"turn_start"}',
        '{"type":"message_start","message":{"role":"assistant","content":[]}}',
        '{"type":"agent_settled"}',
      ];
      const oversized = [toolEnd, toolResult("message_start"), toolResult("message_end")];
      const lines = yield* boundedLines(
        Stream.fromIterable(chunked(`${[...oversized, ...after].join("\n")}\n`, 65536)),
        "drop",
        "discard",
      ).pipe(Stream.runCollect);
      assert.deepStrictEqual(lines, [...oversized.map((line) => dropped(line)), ...after]);
      // The kept 1 KiB holds the fields that Pi writes before the image, even with a long call ID.
      assert.include(dropped(toolEnd).head, '"toolName":"read"');
    }),
  );

  it.effect("holds memory at the limit while it drops a 256 MiB line", () =>
    Effect.gen(function* () {
      // Collect garbage before each sample, so that the peak counts only the buffers still held.
      setFlagsFromString("--expose-gc");
      // SAFETY: with --expose-gc set, a new V8 context defines `gc` as a function with no arguments.
      const gc = runInNewContext("gc") as () => void;
      const arrayBuffers = () => {
        gc();
        return process.memoryUsage().arrayBuffers;
      };
      const chunk = encoder.encode("x".repeat(MIB));
      const baseline = arrayBuffers();
      let peak = baseline;
      let pulls = 0;
      const lines = yield* boundedLines(
        Stream.concat(
          // A fresh buffer on each read, as a child's stdout gives, so a reader that keeps them grows.
          Stream.range(1, 256, 1).pipe(Stream.map(() => chunk.slice())),
          Stream.make(encoder.encode("\ndone\n")),
        ).pipe(
          // Every 16th pull, so that a full collection on each pull doesn't pass the test timeout.
          Stream.tap(() =>
            Effect.sync(() => {
              if (++pulls % 16 === 0) peak = Math.max(peak, arrayBuffers());
            }),
          ),
        ),
        "drop",
        "discard",
      ).pipe(Stream.runCollect);
      assert.deepStrictEqual(lines, [dropped("x".repeat(MIB), 256 * MIB), "done"]);
      assert.isBelow(peak - baseline, 32 * MIB);
    }),
  );

  it.effect("fails the process-owner session on an oversized unfinished frame", () => {
    let launches = 0;
    const spawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
      ChildProcessSpawner.make(() =>
        Effect.sync(() => {
          const first = launches++ === 0;
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(4242),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: first
              ? Stream.fromIterable([
                  ...Array.from({ length: 64 }, () => encoder.encode("x".repeat(65536))),
                  encoder.encode("x"),
                ])
              : Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      ),
    );
    return Effect.gen(function* () {
      const owner = yield* startChildProcess(scriptedTarget, scriptedCommand, Stream.never);
      const failure = yield* owner.stdout.pipe(Stream.runDrain, Effect.flip);
      assert.include(failure.message, "frame exceeds 4 MiB");
      const exited = yield* owner.exit.pipe(Effect.flip);
      assert.strictEqual(exited, failure);
      const generation = yield* owner.generation.pipe(Effect.flip);
      assert.strictEqual(generation, failure);
    }).pipe(Effect.scoped, Effect.provide(spawner));
  });
});
