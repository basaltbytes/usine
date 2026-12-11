import { describe, expect, it } from "@effect/vitest";
import { checkEntry, type MessageEntry, renderMessage } from "@usine/core/message";
import { Arbitrary, Effect, Option, Schema } from "effect";
import {
  apiErrors,
  IdentityUnreadable,
  isApiError,
  RunOperationRejected,
  sharedErrors,
} from "../src/errors/errors.ts";
import {
  apiError,
  catalog,
  catalogEntries,
  coreNamespaces,
  renderCore,
} from "../src/messages/messages.ts";

// Data sampled from each schema, the same on every run.
// @effect-diagnostics unstableApiUsage:off
const samples = <A>(schema: Schema.Codec<A, Schema.JsonObject>) =>
  Arbitrary.sampleEffect(Arbitrary.schema(schema), { count: 8, seed: 1633 });
// @effect-diagnostics unstableApiUsage:error

describe("the core's catalog", () => {
  it.effect("checks every entry and renders a sentence from data that its schema accepts", () =>
    Effect.forEach(catalogEntries, (entry: MessageEntry) =>
      Effect.gen(function* () {
        yield* checkEntry(entry);
        for (const data of yield* samples(entry.data)) {
          const encoded = yield* Schema.encodeEffect(entry.data)(data);
          const rendered = yield* renderMessage(entry, encoded);
          expect(rendered.message.trim(), entry.code).not.toBe("");
          if (Option.isSome(entry.title)) {
            expect(Option.getOrElse(rendered.title, () => "").trim(), entry.code).not.toBe("");
          }
        }
      }),
    ),
  );

  it("keys each entry by its code", () => {
    for (const [code, entry] of Object.entries(catalog)) expect(entry.code).toBe(code);
  });

  it("has an entry for each API error code", () => {
    for (const type of apiErrors) expect(Object.keys(catalog)).toContain(type.code);
  });

  it("computes the core's namespaces from its codes", () => {
    expect([...coreNamespaces].sort()).toEqual(
      [...new Set(Object.keys(catalog).map((code) => code.split(".")[0]))].sort(),
    );
    expect(coreNamespaces.has("code_host")).toBe(true);
    expect(coreNamespaces.has("github")).toBe(false);
  });
});

describe("API errors", () => {
  it.effect("fill message with the sentence of their catalog entry and data", () =>
    Effect.forEach(apiErrors, (type) =>
      Effect.gen(function* () {
        for (const data of yield* samples(type.data)) {
          // SAFETY: each class takes the data that its own schema samples, which the union of classes
          // can't express.
          const error = apiError(type as never, data as never) as {
            readonly code: string;
            readonly data: unknown;
            readonly message: string;
          };
          // SAFETY: the entry of a class's code has the class's data schema.
          const entry = catalog[type.code] as MessageEntry;
          const encoded = yield* Schema.encodeEffect(entry.data)(error.data);
          const rendered = yield* renderMessage(entry, encoded);
          expect(error.code).toBe(type.code);
          expect(error.message, type.code).toBe(rendered.message);
        }
      }),
    ),
  );

  it.effect("encode to the wire's code, data, and message", () =>
    Effect.gen(function* () {
      const error = apiError(RunOperationRejected, {
        runId: RunOperationRejected.data.fields.runId.make("run-1"),
        operation: "retry",
        state: "Running",
      });
      const encoded = yield* Schema.encodeEffect(RunOperationRejected)(error);
      expect(encoded).toEqual({
        code: "run.operation_rejected",
        data: { runId: "run-1", operation: "retry", state: "Running" },
        message: "Run run-1 can't be retried while it is running.",
      });
      expect(error).toBeInstanceOf(Error);
      expect(isApiError(error, "run.operation_rejected")).toBe(true);
      expect(isApiError(error, "run.not_found")).toBe(false);
    }),
  );

  it("escape the Markdown of a string argument in the sentence", () => {
    const error = apiError(IdentityUnreadable, { detail: "[x](http://evil) <script>" });
    expect(error.message).toBe(
      'Could not read the GitHub identity: "\\[x\\]\\(http\\://evil\\) \\<script\\>"',
    );
    expect(renderCore("code_host.identity_unreadable", error.data).message).toBe(error.message);
  });

  it("have one class per code, with the shared codes of the operator middleware", () => {
    expect(new Set(apiErrors.map(({ code }) => code)).size).toBe(apiErrors.length);
    expect(sharedErrors.map(({ code }) => code)).toEqual([
      "access.denied",
      "request.invalid",
      "auth.unauthenticated",
      "auth.cross_site_request",
      "api.version_mismatch",
    ]);
  });
});
