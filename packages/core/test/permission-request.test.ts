import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { outcomeLine, PermissionRequest } from "../src/permission-request.ts";

const answered = (
  outcome:
    | { readonly _tag: "Failed"; readonly error: string }
    | { readonly _tag: "Ran"; readonly result: string },
) =>
  Schema.decodeEffect(Schema.toCodecJson(PermissionRequest))({
    id: "r1",
    conversation: "c1",
    audience: { _tag: "Project", project: "main" },
    turn: "t1",
    toolCall: null,
    call: {
      operation: "moveBoardItem",
      summary: "Move a repository item",
      arguments: {},
      target: "acme/app#3",
      scope: { _tag: "Project", project: "main" },
      permission: "operate",
    },
    requestedAt: "2026-12-08T13:24:27.988Z",
    state: {
      ...outcome,
      allowance: {
        _tag: "AllowedOnce",
        by: { id: 1, login: "alice" },
        at: "2026-12-08T13:24:33.393Z",
      },
      endedAt: "2026-12-08T13:24:33.439Z",
    },
    reportedIn: null,
  });

describe("outcomeLine", () => {
  it.effect("shows the message of a failed call's API error, not only its HTTP status", () =>
    Effect.gen(function* () {
      const api = yield* answered({
        _tag: "Failed",
        error: 'HTTP 409\n{"error":"RunNotRetryable","message":"The run is not failed."}',
      });
      assert.strictEqual(
        outcomeLine(api),
        "- Move a repository item: acme/app#3. Allowed once by alice. Failed: The run is not failed.",
      );
      const other = yield* answered({ _tag: "Failed", error: "HTTP 502\nBad gateway" });
      assert.strictEqual(
        outcomeLine(other),
        "- Move a repository item: acme/app#3. Allowed once by alice. Failed: HTTP 502",
      );
    }),
  );

  it.effect("links what a call created", () =>
    Effect.gen(function* () {
      const created = yield* answered({
        _tag: "Ran",
        result: '{"number":7,"url":"https://github.com/acme/app/issues/7"}',
      });
      assert.strictEqual(
        outcomeLine(created),
        "- Move a repository item: acme/app#3. Allowed once by alice. Ran: https://github.com/acme/app/issues/7",
      );
      const acknowledged = yield* answered({ _tag: "Ran", result: '{"ok":true}' });
      assert.strictEqual(
        outcomeLine(acknowledged),
        "- Move a repository item: acme/app#3. Allowed once by alice. Ran.",
      );
    }),
  );
});
