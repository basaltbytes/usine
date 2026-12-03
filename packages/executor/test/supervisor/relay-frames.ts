import { type Cause, Effect, Queue, Result, Sink, Stream } from "effect";
import {
  encodeFrame,
  type Frame,
  frameDecoder,
  FrameType,
  MAX_FRAME_PAYLOAD,
} from "../../src/supervisor/relay-channel.ts";
import type { Answer } from "./runtime-fixture.ts";

const encoder = new TextEncoder();

/**
 * The relay main's end of a relay channel, in memory: the test sends frames on `input`, as the
 * relay main does through the bridge, and the host's frames arrive in `received`. `answer` is a
 * bridge process with this channel as its stdout and stdin.
 */
export const fakeBridge = Effect.gen(function* () {
  const fromContainer = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const received: Array<Frame> = [];
  const decode = frameDecoder();
  const output = Sink.forEach((chunk: Uint8Array) =>
    Effect.sync(() => {
      const frames = decode(chunk);
      if (Result.isFailure(frames)) throw new Error(frames.failure);
      received.push(...frames.success);
    }),
  );
  const input = Stream.fromQueue(fromContainer);
  const send = (frame: Uint8Array) => Queue.offer(fromContainer, frame);
  /** Ends the channel's input, as a bridge that exits. */
  const close = Queue.end(fromContainer);
  /** Opens `stream` and sends `bytes` on it. */
  const open = (stream: number, bytes: Uint8Array = new Uint8Array(0)) =>
    Effect.gen(function* () {
      yield* send(encodeFrame(FrameType.open, stream));
      for (let start = 0; start < bytes.byteLength; start += MAX_FRAME_PAYLOAD)
        yield* send(
          encodeFrame(FrameType.data, stream, bytes.subarray(start, start + MAX_FRAME_PAYLOAD)),
        );
    });
  /** Waits until the host ends or resets `stream`, and returns the bytes it sent on it, as text. */
  const responseOf = (stream: number) =>
    Effect.sleep("10 millis").pipe(
      Effect.repeat({
        until: () =>
          received.some(({ type, stream: id }) => id === stream && type !== FrameType.data),
      }),
      Effect.map(() =>
        Buffer.concat(
          received
            .filter(({ type, stream: id }) => id === stream && type === FrameType.data)
            .map(({ payload }) => payload),
        ).toString("utf8"),
      ),
      Effect.timeout("20 seconds"),
    );
  const answer: Answer = { stdout: input, stdin: output, exitCode: 0 };
  return { input, output, send, close, open, responseOf, received, answer };
});

/** An HTTP/1.1 request that closes its connection after the response. */
export const httpRequest = (path: string, body: string) =>
  encoder.encode(
    [
      `POST ${path} HTTP/1.1`,
      "Host: relay",
      "Content-Type: application/json",
      `Content-Length: ${Buffer.byteLength(body)}`,
      "Connection: close",
      "",
      body,
    ].join("\r\n"),
  );

/** The status code of the HTTP response in `text`. */
export const statusOf = (text: string) => Number(/^HTTP\/1\.1 (\d{3})/u.exec(text)?.[1]);
