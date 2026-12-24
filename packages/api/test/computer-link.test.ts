import { assert, describe, it } from "@effect/vitest";
import { ComputerId, ComputerName } from "@usine/core/computer";
import { Effect, Option } from "effect";
import {
  decodeComputerFrame,
  decodeInstanceFrame,
  encodeComputerFrame,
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
      const frame = yield* encodeComputerFrame(hello);
      assert.deepStrictEqual(protocolMismatch(frame), Option.none());
      const read = yield* decodeComputerFrame(frame);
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

describe("a frame of a computer link", () => {
  it.effect("is refused with a field that this version doesn't know, at any depth", () =>
    Effect.gen(function* () {
      const ping = yield* decodeComputerFrame('{"_tag":"Ping"}');
      assert.strictEqual(ping._tag, "Ping");
      const report =
        '{"harness":"claude","found":false,"version":null,"minimumVersion":"2.1.311","meetsMinimum":false,"signedIn":false,"signIn":null,"models":[]';
      const known = yield* decodeComputerFrame(
        `{"_tag":"HarnessesChecked","harnesses":[${report}}]}`,
      );
      assert.strictEqual(known._tag, "HarnessesChecked");
      const refused = [
        Effect.asVoid(decodeComputerFrame('{"_tag":"Ping","unknown":42}')),
        decodeComputerFrame(
          `{"_tag":"HarnessesChecked","harnesses":[${report},"email":"ada@example.com"}]}`,
        ).pipe(Effect.asVoid),
        Effect.asVoid(decodeInstanceFrame('{"_tag":"CheckHarnesses","unknown":42}')),
      ];
      for (const decoded of refused) {
        const error = yield* Effect.flip(decoded);
        assert.strictEqual(error._tag, "SchemaError");
      }
    }),
  );
});
