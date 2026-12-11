import { describe, expect, it } from "@effect/vitest";
import { type Brand, DateTime, Effect, Exit, Schema } from "effect";
import { openUnion } from "../src/open-union.ts";

class Notice extends Schema.Class<Notice, Brand.Brand<"test/Notice">>("Notice")({
  title: Schema.String,
  at: Schema.DateTimeUtcFromString,
}) {}

class Approval extends Schema.TaggedClass<Approval, Brand.Brand<"test/Approval">>()("Approval", {
  id: Schema.String,
  notice: Notice,
  runId: Schema.String,
}) {}

class Quota extends Schema.TaggedClass<Quota, Brand.Brand<"test/Quota">>()("Quota", {
  id: Schema.String,
  notice: Notice,
  usedPercent: Schema.Finite,
}) {}

const Need = openUnion([Approval, Quota], { id: Schema.String, notice: Notice });
const decode = Schema.decodeUnknownEffect(Need);
const encode = Schema.encodeEffect(Need);
const notice = { title: "Look", at: "2026-12-11T09:00:00.000Z" };

describe("openUnion", () => {
  it.effect("decodes a known member as the member", () =>
    Effect.gen(function* () {
      const need = yield* decode({ _tag: "Approval", id: "a", notice, runId: "run-1" });
      const wire = yield* encode(need);
      expect(need).toBeInstanceOf(Approval);
      expect(wire).toEqual({ _tag: "Approval", id: "a", notice, runId: "run-1" });
    }),
  );

  it.effect("decodes another tag to Unknown with the wire's tag and the common fields", () =>
    Effect.gen(function* () {
      const need = yield* decode({ _tag: "Sentry", id: "s", notice, issue: 42 });
      expect(need).toEqual({
        _tag: "Unknown",
        tag: "Sentry",
        id: "s",
        notice: Notice.make({ title: "Look", at: DateTime.makeUnsafe(notice.at) }),
      });
      expect(need.notice).toBeInstanceOf(Notice);
    }),
  );

  it.effect("encodes an unknown member back to its wire shape, without the undeclared fields", () =>
    Effect.gen(function* () {
      const need = yield* decode({ _tag: "Sentry", id: "s", notice, issue: 42 });
      const wire = yield* encode(need);
      const again = yield* decode(wire);
      expect(wire).toEqual({ _tag: "Sentry", id: "s", notice });
      expect(again).toEqual(need);
    }),
  );

  it.effect(
    "refuses a known tag whose fields don't decode, and an unknown one without a common field",
    () =>
      Effect.gen(function* () {
        const malformed = yield* Effect.exit(
          decode({ _tag: "Quota", id: "q", notice, usedPercent: "high" }),
        );
        const bare = yield* Effect.exit(decode({ _tag: "Sentry", id: "s" }));
        expect(Exit.isFailure(malformed)).toBe(true);
        expect(Exit.isFailure(bare)).toBe(true);
      }),
  );

  it.effect("keys a union on another field, and reads the known tags from a literal union", () =>
    Effect.gen(function* () {
      const Target = openUnion(
        [Schema.Struct({ kind: Schema.Literals(["run", "item"]), id: Schema.String })],
        { id: Schema.String },
        { key: "kind" },
      );
      const known = yield* Schema.decodeEffect(Target)({ kind: "run", id: "r" });
      const unknown = yield* Schema.decodeEffect(Target)({ kind: "lane", id: "l" });
      const wire = yield* Schema.encodeEffect(Target)(unknown);
      expect(known).toEqual({ kind: "run", id: "r" });
      expect(unknown).toEqual({ kind: "Unknown", tag: "lane", id: "l" });
      expect(wire).toEqual({ kind: "lane", id: "l" });
    }),
  );

  it("dies on a member without a literal discriminator", () => {
    expect(() => openUnion([Schema.Struct({ id: Schema.String })], {})).toThrow(
      "declares no literal _tag",
    );
  });
});
