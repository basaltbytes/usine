import { Effect, Stream } from "effect";

export const MAX_PROTOCOL_LINE_BYTES = 4 * 1024 ** 2;

/** The number of leading bytes that a {@link DroppedLine} keeps. */
export const DROPPED_LINE_HEAD_BYTES = 1024;

/** A protocol line longer than the byte limit, which `boundedLines` skipped in `"drop"` mode. */
export interface DroppedLine {
  /** The line's length in bytes, without its line feed. */
  readonly sizeBytes: number;
  /**
   * The line's first {@link DROPPED_LINE_HEAD_BYTES} bytes, decoded as UTF-8. A character cut at
   * the end decodes as U+FFFD.
   */
  readonly head: string;
}

/** Returns `line` for a log record, cut to its first 200 characters. */
export const previewLine = (line: string): string =>
  line.length > 200 ? `${line.slice(0, 200)}…` : line;

/**
 * Bounds complete and unfinished protocol lines before text or JSON decoding.
 *
 * With a failure factory as `overflow`, a line longer than `limitBytes` fails the stream with its
 * result. With `"drop"`, the stream emits a {@link DroppedLine} in that line's place and continues
 * with the next line; memory stays at `limitBytes` while the rest of the line is discarded.
 */
export function boundedLines<E, R, E2>(
  source: Stream.Stream<Uint8Array, E, R>,
  overflow: () => E2,
  finalLine?: "emit" | "discard",
  limitBytes?: number,
): Stream.Stream<string, E | E2, R>;
export function boundedLines<E, R>(
  source: Stream.Stream<Uint8Array, E, R>,
  overflow: "drop",
  finalLine?: "emit" | "discard",
  limitBytes?: number,
): Stream.Stream<string | DroppedLine, E, R>;
export function boundedLines<E, R, E2>(
  source: Stream.Stream<Uint8Array, E, R>,
  overflow: (() => E2) | "drop",
  finalLine: "emit" | "discard" = "emit",
  limitBytes = MAX_PROTOCOL_LINE_BYTES,
): Stream.Stream<string | DroppedLine, E | E2, R> {
  return Stream.suspend(() => {
    const bytes = new Uint8Array(limitBytes);
    const headBytes = Math.min(DROPPED_LINE_HEAD_BYTES, limitBytes);
    let size = 0;
    // The current line's byte count once it passed the limit; `bytes` then holds only its head.
    let dropping: number | undefined;
    const decoder = new TextDecoder();
    const terminated =
      finalLine === "emit" ? Stream.concat(source, Stream.succeed(new Uint8Array([10]))) : source;
    return terminated.pipe(
      Stream.mapEffect((chunk) =>
        Effect.gen(function* () {
          const lines: Array<string | DroppedLine> = [];
          let start = 0;
          while (start < chunk.length) {
            const newline = chunk.indexOf(10, start);
            const end = newline === -1 ? chunk.length : newline;
            if (dropping !== undefined) {
              dropping += end - start;
            } else if (size + end - start > limitBytes) {
              if (overflow !== "drop") return yield* Effect.fail(overflow());
              bytes.set(chunk.subarray(start, start + Math.max(0, headBytes - size)), size);
              dropping = size + end - start;
            } else {
              bytes.set(chunk.subarray(start, end), size);
              size += end - start;
            }
            if (newline === -1) break;
            if (dropping === undefined) {
              lines.push(decoder.decode(bytes.subarray(0, size)).replace(/\r$/u, ""));
            } else {
              lines.push({
                sizeBytes: dropping,
                head: decoder.decode(bytes.subarray(0, headBytes)),
              });
              dropping = undefined;
            }
            size = 0;
            start = end + 1;
          }
          return lines;
        }),
      ),
      Stream.flatMap((lines) => Stream.fromIterable(lines)),
    );
  });
}
