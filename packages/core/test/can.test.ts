import { describe, expect, it } from "@effect/vitest";
import { Can, allowed, refused, refusal } from "../src/can.ts";
import { Message, MessageCode } from "../src/message.ts";
import { Schema } from "effect";

const notWaiting = Message.make({
  code: MessageCode.make("run.not_waiting"),
  data: { state: "Running" },
  message: "This run isn't waiting for approval.",
});

describe("Can", () => {
  it("round-trips an allowed and a refused entry through JSON", () => {
    const codec = Schema.toCodecJson(Can);
    for (const entry of [allowed, refused(notWaiting)]) {
      expect(Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(entry))).toEqual(entry);
    }
    expect(Schema.encodeSync(codec)(refused(notWaiting))).toEqual({
      allowed: false,
      reason: {
        code: "run.not_waiting",
        data: { state: "Running" },
        message: "This run isn't waiting for approval.",
      },
    });
  });

  it("gives the sentence of a refused entry and none for an allowed one", () => {
    expect(refusal(refused(notWaiting))).toBe("This run isn't waiting for approval.");
    expect(refusal(allowed)).toBeUndefined();
  });

  it("refuses a message code that isn't dot-separated lowercase segments", () => {
    expect(() => MessageCode.make("Run.NotWaiting")).toThrow();
    expect(() => MessageCode.make("run")).toThrow();
  });
});
