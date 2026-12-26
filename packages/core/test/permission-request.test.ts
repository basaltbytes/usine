import { assert, it } from "@effect/vitest";
import { DateTime, Option, Schema } from "effect";
import { GitHubUserId, InstanceScope } from "../src/access.ts";
import { ConversationId, TurnId, TurnMember } from "../src/conversation.ts";
import { OperatorLogin } from "../src/operator.ts";
import {
  allow,
  AllowedOnce,
  CallTarget,
  OperationCall,
  OperationName,
  outcomeLine,
  PermissionRequestId,
  PermissionRequest,
  CallEffect,
  isSameCall,
  requested,
  settle,
} from "../src/permission-request.ts";

const at = DateTime.makeUnsafe(0);
const by = TurnMember.make({ id: GitHubUserId.make(1), login: OperatorLogin.make("alice") });
const request = allow(
  requested({
    id: PermissionRequestId.make("r-1"),
    conversation: ConversationId.make("c-1"),
    audience: InstanceScope.make(),
    turn: TurnId.make("t-1"),
    toolCall: Option.none(),
    call: OperationCall.make({
      operation: OperationName.make("moveBoardItem"),
      summary: "Move a repository item",
      arguments: {},
      target: CallTarget.make("owner/repo#3"),
      scope: InstanceScope.make(),
      permission: "operate",
    }),
    requestedAt: at,
  }),
  AllowedOnce.make({ by, at }),
);

it.each([
  [
    'HTTP 404\n{"error":"BoardLaneNotFoundError","message":"Lane Ready was not found."}',
    "Lane Ready was not found.",
  ],
  [
    'HTTP 409 usine.lane_read_only: Read-only.\n{"code":"usine.lane_read_only","message":"Read-only."}',
    "Read-only.",
  ],
  ['HTTP 500\n{"message":"First.\\nSecond."}', "First."],
  ['HTTP 500\n{"message":', "HTTP 500"],
  ['HTTP 500\n{"message":" "}', "HTTP 500"],
  ['HTTP 2 stream reset\n{"message":"Retry later."}', "HTTP 2 stream reset"],
  ['\nHTTP 503 from upstream\n{"message":"Retry later."}', "HTTP 503 from upstream"],
  ["Access denied.\nDetails", "Access denied."],
])("reports the failure in one line for %s", (error, reason) => {
  const line = outcomeLine(settle(request, at, { _tag: "Refused", error }));
  assert.strictEqual(
    line,
    `- Move a repository item: owner/repo#3. Allowed once by alice. Failed: ${reason}`,
  );
});

it("preserves resolved and newly created targets when a settled permission request is stored", () => {
  const targets = [
    { kind: "run", id: "original" },
    { kind: "item", id: "repo#3" },
    { kind: "checks", id: "repo#3", head: "a".repeat(40) },
    { kind: "need", key: { id: "run-failure", revision: "failed" } },
    { kind: "worker", id: "builder" },
    { kind: "source", id: "github" },
  ] as const;
  const effects = Schema.decodeOption(Schema.Array(CallEffect))(targets);
  assert(Option.isSome(effects));
  const call = OperationCall.make({ ...request.call, effects: effects.value });
  const allowed = allow(requested({ ...request, call }), AllowedOnce.make({ by, at }));
  const created = Schema.decodeOption(CallEffect)({ kind: "ask", id: "budget" });
  assert(Option.isSome(created));
  const settled = settle(allowed, at, { _tag: "Succeeded", result: "{}", created: created.value });
  const codec = PermissionRequest.pipe(Schema.toCodecJson, Schema.fromJsonString);
  const stored = Schema.encodeOption(codec)(settled);
  const restored = Option.flatMap(stored, Schema.decodeOption(codec));
  assert(Option.isSome(restored) && restored.value.state._tag === "Ran");
  assert.deepStrictEqual(restored.value.call.effects, effects.value);
  assert.deepStrictEqual(restored.value.state.created, created.value);
  assert.strictEqual(restored.value.state.result, "{}");
  const existing = settle(request, at, { _tag: "Succeeded", result: "ok" });
  assert(existing.state._tag === "Ran");
  assert.isUndefined(existing.state.created);
});

it("recognizes a repeated call only by an equal operation, target, and arguments", () => {
  const call = (over: { operation?: string; target?: string; lane?: string } = {}) =>
    OperationCall.make({
      ...request.call,
      operation: OperationName.make(over.operation ?? "moveBoardItem"),
      target: CallTarget.make(over.target ?? "owner/repo#3"),
      arguments: { number: 3, body: { lane: over.lane ?? "ready" } },
    });
  assert.isTrue(isSameCall(call(), call()), "a rerun must not repeat an approved call");
  // A different call must ask for its own permission.
  assert.isFalse(isSameCall(call(), call({ operation: "removeBoardItem" })));
  assert.isFalse(isSameCall(call(), call({ target: "owner/repo#4" })));
  assert.isFalse(isSameCall(call(), call({ lane: "done" })));
});

it("rejects a stored call effect without an identity", () => {
  const decode = Schema.decodeUnknownOption(CallEffect);
  assert.isTrue(Option.isNone(decode({ kind: "run" })));
});
