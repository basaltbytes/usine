import { gitHubItemKey } from "@usine/github/item";
import { CreatedIssue } from "@usine/api/board";
import { RunAgainResult } from "@usine/core/run/again";
import { permits } from "@usine/core/access";
import { callCeiling, type CallOutcome, type OperationCall } from "@usine/core/permission-request";
import { OperationName as PluginOperationName } from "@usine/core/plugin";
import { ActingCalls, ActorRefused } from "@usine/orchestrator/conversation/permissions/acting";
import { Effect, Layer, Option, Redacted, Result, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { Authentication } from "../auth/authentication.ts";
import { ceilingAdmits, OperationId } from "../auth/model.ts";
import { routedOperatorCall } from "../mcp/http.ts";
import {
  CALL_OPERATION,
  CALL_OPERATION_TOOL,
  OperatorToolCatalog,
  operationTool,
  operatorRequest,
  toolResult,
} from "../mcp/tools.ts";

/**
 * The OpenAPI operation ID of the operation `name`: the operations route for `callOperation`, and
 * the operator operation `name` otherwise.
 */
const operationId = (name: string) =>
  OperationId.make(name === CALL_OPERATION_TOOL ? CALL_OPERATION : `operator.${name}`);

/** The plugin's operation that a call of `callOperation` names; `None` for any other call. */
const pluginOperationOf = (call: OperationCall) =>
  call.operation === CALL_OPERATION_TOOL
    ? Schema.decodeUnknownOption(PluginOperationName)(call.arguments.operation)
    : Option.none<PluginOperationName>();

/**
 * Runs the calls that members allow as those members. A member's access is their current role
 * bindings within the credential they answered with. Each call goes through `router` with a
 * credential that lives only for the call, has the member's access within the call's scope, and
 * can call only the call's operation, so the route policy, the operation's own checks, and its
 * audit apply, and the audit names the member.
 */
export const actingCallsLayer = Layer.effect(
  ActingCalls,
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    const authentication = yield* Authentication;
    const { document, byName } = yield* OperatorToolCatalog;
    return ActingCalls.of({
      access: Effect.fn("Supervisor.actorAccess")(function* ({ member, credential }) {
        yield* Effect.annotateCurrentSpan({ member: member.login });
        const posting = yield* authentication
          .postingAccess(member.id, credential)
          .pipe(Effect.mapError(({ message }) => ActorRefused.make({ message })));
        return {
          permits: ({ operation, permission, scope }) =>
            permits(posting.permissions, permission, scope) &&
            ceilingAdmits(posting.operations, operationId(operation)),
        };
      }),
      run: Effect.fn("Supervisor.runAllowedCall")(function* ({ member, credential }, call) {
        yield* Effect.annotateCurrentSpan({ member: member.login, operation: call.operation });
        const pluginOperation = pluginOperationOf(call);
        // A call of `callOperation` runs the plugin's operation that it names, and no other.
        const tool =
          call.operation === CALL_OPERATION_TOOL
            ? Option.getOrUndefined(
                Option.flatMap(pluginOperation, (name) =>
                  operationTool(document, [], [name], "supervisor"),
                ),
              )
            : byName.get(call.operation);
        if (tool === undefined)
          return {
            _tag: "Refused",
            error: `The operation ${call.operation} no longer exists.`,
          } satisfies CallOutcome;
        const request = operatorRequest(tool, call.arguments);
        if (Result.isFailure(request))
          return { _tag: "Refused", error: request.failure } satisfies CallOutcome;
        const response = yield* Effect.scoped(
          Effect.gen(function* () {
            const secret = yield* authentication.callCredential(
              member.id,
              credential,
              callCeiling(call),
              operationId(call.operation),
              Option.getOrUndefined(pluginOperation),
            );
            return yield* routedOperatorCall(router, {
              authorization: `Bearer ${Redacted.value(secret)}`,
            })(request.success);
          }),
        );
        const result = toolResult(tool, response);
        const text = result.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n");
        yield* Effect.logInfo("Ran an allowed supervisor call", {
          member: member.login,
          operation: call.operation,
          pluginOperation: Option.getOrNull(pluginOperation),
          status: response.status,
        });
        if (result.isError === true) return { _tag: "Refused", error: text } satisfies CallOutcome;
        if (call.operation === "createIssue") {
          const issue = yield* Schema.decodeEffect(Schema.fromJsonString(CreatedIssue))(
            response.text,
          ).pipe(Effect.orDie);
          return {
            _tag: "Succeeded",
            result: text,
            created: { kind: "item", id: gitHubItemKey(issue.repository, issue.number) },
          } satisfies CallOutcome;
        }
        if (call.operation === "runAgain") {
          const opened = yield* Schema.decodeEffect(Schema.fromJsonString(RunAgainResult))(
            response.text,
          ).pipe(Effect.orDie);
          return {
            _tag: "Succeeded",
            result: text,
            created:
              opened._tag === "Claimed"
                ? { kind: "run", id: opened.runId }
                : { kind: "ask", id: opened.ask.id },
          } satisfies CallOutcome;
        }
        return { _tag: "Succeeded", result: text } satisfies CallOutcome;
      }),
    });
  }),
);
