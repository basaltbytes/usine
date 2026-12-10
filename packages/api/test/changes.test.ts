import { expect, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import { ChangeNotice } from "../src/changes.ts";

const decode = Schema.decodeUnknownEffect(ChangeNotice);

it.effect("decodes a change notice from its wire JSON and encodes it back unchanged", () =>
  Effect.gen(function* () {
    const json = { revision: 4, reset: false, changes: [{ kind: "run", id: "run-1" }] };
    const notice = yield* decode(json);
    const encoded = yield* Schema.encodeEffect(ChangeNotice)(notice);
    expect(notice.revision).toBe(4);
    expect(encoded).toEqual(json);
  }),
);

it.effect("refuses a negative revision and an unknown change kind", () =>
  Effect.gen(function* () {
    const negative = yield* Effect.exit(decode({ revision: -1, reset: false, changes: [] }));
    const unknownKind = yield* Effect.exit(
      decode({ revision: 0, reset: true, changes: [{ kind: "file", id: "x" }] }),
    );
    expect(Exit.isFailure(negative)).toBe(true);
    expect(Exit.isFailure(unknownKind)).toBe(true);
  }),
);
