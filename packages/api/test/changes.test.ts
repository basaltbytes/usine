import { RepositoryName } from "@usine/core/repository";
import { expect, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import { ChangeNotice, isStale, staleOn } from "../src/changes.ts";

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

it.effect("decodes a change of a kind it doesn't know, and encodes it back to the wire", () =>
  Effect.gen(function* () {
    const json = { revision: 5, reset: false, changes: [{ kind: "lane", id: "done", extra: 1 }] };
    const notice = yield* decode(json);
    const encoded = yield* Schema.encodeEffect(ChangeNotice)(notice);
    expect(notice.changes).toEqual([{ kind: "Unknown", tag: "lane", id: "done" }]);
    expect(encoded).toEqual({ ...json, changes: [{ kind: "lane", id: "done" }] });
  }),
);

it.effect("refuses a negative revision, and a change without an ID", () =>
  Effect.gen(function* () {
    const negative = yield* Effect.exit(decode({ revision: -1, reset: false, changes: [] }));
    const anonymous = yield* Effect.exit(
      decode({ revision: 0, reset: true, changes: [{ kind: "file" }] }),
    );
    expect(Exit.isFailure(negative)).toBe(true);
    expect(Exit.isFailure(anonymous)).toBe(true);
  }),
);

it("matches a repository from an opaque item's notice", () => {
  const rule = staleOn({ kind: "item", repository: ["owner", "name"] });
  const change = { kind: "item", id: "opaque", repository: RepositoryName.make("o/a") } as const;
  expect(isStale(rule, { owner: "o", name: "a" }, change)).toBe(true);
  expect(isStale(rule, { owner: "o", name: "b" }, change)).toBe(false);
});
