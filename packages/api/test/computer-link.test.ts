import { assert, describe, it } from "@effect/vitest";
import { ComputerId, ComputerName } from "@usine/core/computer";
import { Effect, Option, Schema } from "effect";
import {
  ComputerFrame,
  LINK_PROTOCOL,
  protocolMismatch,
  type ComputerMessage,
} from "../src/computer/link.ts";

const hello: ComputerMessage = {
  _tag: "Hello",
  protocol: LINK_PROTOCOL,
  version: "0.10.0",
  computer: ComputerId.make("laptop"),
  name: ComputerName.make("ada-laptop"),
  harnesses: [],
};

/** A `Hello` of `protocol` whose other fields this version can't read. */
const helloOf = (protocol: number) => `{"_tag":"Hello","protocol":${protocol},"host":"x"}`;

describe("the protocol version of a computer link", () => {
  it.effect("accepts a computer of this protocol", () =>
    Effect.gen(function* () {
      const frame = yield* Schema.encodeEffect(ComputerFrame)(hello);
      assert.deepStrictEqual(protocolMismatch(frame), Option.none());
      const read = yield* Schema.decodeEffect(ComputerFrame)(frame);
      assert.deepStrictEqual(read, hello);
    }),
  );

  it("names the older side to update, also when it can't read the rest of the message", () => {
    const older = protocolMismatch(helloOf(LINK_PROTOCOL - 1));
    const newer = protocolMismatch(helloOf(LINK_PROTOCOL + 1));
    assert.deepStrictEqual(
      [older, newer].map((mismatch) => Option.getOrThrow(mismatch).update),
      ["computer", "instance"],
    );
    assert.strictEqual(Option.getOrThrow(protocolMismatch("{}")).update, "computer");
  });
});
