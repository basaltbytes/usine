import { assert, it } from "@effect/vitest";
import { DateTime, Option } from "effect";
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
