import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import { Action, Entry, Field, Notice } from "../src/display.ts";

const refusedCan = {
  allowed: false,
  reason: { code: "access.denied", data: {}, message: "You can't retry runs in this project." },
};

const operationJson = {
  _tag: "Operation",
  label: "Retry the run",
  operation: "usine.retry",
  parameters: { runId: "run-1" },
  repository: null,
  confirm: true,
  can: refusedCan,
};

const noticeJson = {
  code: "sentry.token_refused",
  data: { project: "acme" },
  severity: "warning",
  title: "Sentry refused the token",
  message: "Sentry refused the token of **acme**.",
  actions: [
    { _tag: "Open", label: "Open the token page", url: "https://sentry.io/settings/tokens/" },
    { ...operationJson, repository: "acme/api", can: { allowed: true } },
  ],
};

const fieldJson = (key: string, input: Schema.Json) => ({
  key,
  label: key,
  help: null,
  input,
  required: false,
  default: null,
});

const fieldsJson = [
  fieldJson("title", { _tag: "Text" }),
  fieldJson("token", { _tag: "Secret", set: true }),
  fieldJson("limit", { _tag: "Number" }),
  fieldJson("enabled", { _tag: "Toggle" }),
  fieldJson("level", { _tag: "Choice", options: [{ value: "high", label: "High" }] }),
  fieldJson("labels", { _tag: "List" }),
  fieldJson("when", { _tag: "Expression" }),
];

const entryJson = {
  label: "Archived in Sentry",
  summary: null,
  link: { _tag: "Open", label: "Open the issue", url: "https://sentry.io/issues/1/" },
  state: "done",
};

/** Decodes `json` with `schema`'s JSON codec, then encodes it back. */
const roundTrip = <S extends Schema.Top>(schema: S, json: Schema.Json) =>
  Effect.gen(function* () {
    const codec = Schema.toCodecJson(schema);
    const decoded = yield* Schema.decodeEffect(codec)(json);
    return yield* Schema.encodeEffect(codec)(decoded);
  });

describe("display blocks", () => {
  it.effect("round-trip a notice with both forms of action through JSON", () =>
    Effect.gen(function* () {
      const notice = yield* roundTrip(Notice, noticeJson);
      const action = yield* roundTrip(Action, operationJson);
      expect(notice).toEqual(noticeJson);
      expect(action).toEqual(operationJson);
    }),
  );

  it.effect("round-trip a field of every input kind and an entry through JSON", () =>
    Effect.gen(function* () {
      const fields = yield* roundTrip(Schema.Array(Field), fieldsJson);
      const entry = yield* roundTrip(Entry, entryJson);
      expect(fields).toEqual(fieldsJson);
      expect(entry).toEqual(entryJson);
    }),
  );

  it("refuse an input kind outside the closed set and a secret without `set`", () => {
    const decode = Schema.decodeUnknownExit(Schema.toCodecJson(Field));
    expect(Exit.isFailure(decode(fieldJson("color", { _tag: "Color" })))).toBe(true);
    expect(Exit.isFailure(decode(fieldJson("token", { _tag: "Secret" })))).toBe(true);
  });

  it("refuse an operation action whose operation isn't an operation name", () => {
    const decode = Schema.decodeUnknownExit(Schema.toCodecJson(Action));
    expect(Exit.isFailure(decode({ ...operationJson, operation: "retry" }))).toBe(true);
  });
});
