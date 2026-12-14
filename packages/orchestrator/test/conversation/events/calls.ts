import {
  createdEffectDecoder,
  type WriteRequest,
  type WriteOperation,
  type SameTargetErrors,
} from "../../../src/operator/operations/declarations.ts";
import { resolveWriteRequest } from "../../../src/operator/operations/resolution.ts";
import {
  allow,
  AllowedOnce,
  requested,
  PermissionRequestId,
  settle,
  OperationCall,
  OperationName,
} from "@usine/core/permission-request";
import { PermissionStore } from "../../../src/conversation/permissions/store.ts";
import type { Conversation, Turn } from "@usine/core/conversation";
import type { ItemKey } from "@usine/core/item";
import { DateTime, Effect, Option } from "effect";

export const supervisorCalls = Effect.fn("Test.supervisorCalls")(function* (
  conversation: Conversation,
  turn: Turn,
  ciItem: ItemKey,
) {
  const permissions = yield* PermissionStore;
  return Effect.fn("Test.begin")(function* (write: WriteRequest, id: string = write.operation) {
    const now = yield* DateTime.now;
    const resolved = yield* resolveWriteRequest<WriteOperation, SameTargetErrors<never>>(
      {
        run: () =>
          Effect.succeed({
            scope: conversation.scope,
            ciItem: Option.some(ciItem),
          }),
        repository: () => Effect.succeed(conversation.scope),
        loop: () => Effect.die("unexpected loop"),
        cycleBudgetAsk: () => Effect.succeed(conversation.scope),
      },
      write,
    );
    const call = OperationCall.make({
      operation: OperationName.make(write.operation),
      summary: write.operation,
      arguments: {},
      target: resolved.target,
      scope: resolved.scope,
      permission: resolved.permission,
      effects: resolved.effects,
    });
    const request = allow(
      requested({
        id: PermissionRequestId.make(id),
        conversation: conversation.id,
        turn: turn.id,
        audience: conversation.scope,
        call,
        requestedAt: now,
        toolCall: Option.none(),
      }),
      AllowedOnce.make({ by: turn.member, at: now }),
    );
    yield* permissions.create(request, Option.none());
    return Effect.fn("Test.finishCall")(function* (result = "{}") {
      const decode = createdEffectDecoder(call.operation);
      const success = { _tag: "Succeeded" as const, result };
      const outcome =
        decode === undefined ? success : { ...success, created: yield* decode(result) };
      const ended = yield* DateTime.now;
      yield* permissions.transition(request, settle(request, ended, outcome), Option.none());
    });
  });
});
