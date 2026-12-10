import { describe, expect, it } from "@effect/vitest";
import { Can, allowed, refused, refusal } from "../src/can.ts";
import { Message, MessageCode } from "../src/message.ts";
import { Effect, Schema } from "effect";

const notWaiting = Message.make({
  code: MessageCode.make("run.not_waiting"),
  data: { state: "Running" },
  message: "This run isn't waiting for approval.",
});

describe("Can", () => {
  it.effect("round-trips an allowed and a refused entry through JSON", () =>
    Effect.gen(function* () {
      const codec = Schema.toCodecJson(Can);
      for (const entry of [allowed, refused(notWaiting)]) {
        const json = yield* Schema.encodeEffect(codec)(entry);
        const decoded = yield* Schema.decodeEffect(codec)(json);
        expect(decoded).toEqual(entry);
      }
      const wire = yield* Schema.encodeEffect(codec)(refused(notWaiting));
      expect(wire).toEqual({
        allowed: false,
        reason: {
          code: "run.not_waiting",
          data: { state: "Running" },
          message: "This run isn't waiting for approval.",
        },
      });
    }),
  );

  it("gives the sentence of a refused entry and none for an allowed one", () => {
    expect(refusal(refused(notWaiting))).toBe("This run isn't waiting for approval.");
    expect(refusal(allowed)).toBeUndefined();
  });

  it("refuses a message code that isn't dot-separated lowercase segments", () => {
    expect(() => MessageCode.make("Run.NotWaiting")).toThrow();
    expect(() => MessageCode.make("run")).toThrow();
  });
});
