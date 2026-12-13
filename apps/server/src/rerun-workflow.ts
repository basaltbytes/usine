import { OperatorApi } from "@usine/api/operator";
import type { InstanceDirectory } from "@usine/core/instance";
import { Console, Effect } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import type { RerunWorkflowCommand } from "./cli.ts";
import { OperatorCommandError, operatorTarget } from "./instance/target.ts";

export const rerunWorkflow = Effect.fn("Cli.rerunWorkflow")(function* (
  directory: InstanceDirectory,
  { origin, request }: RerunWorkflowCommand,
) {
  yield* Effect.annotateCurrentSpan({ ...request });
  const target = yield* operatorTarget(directory, origin);
  const client = yield* HttpApiClient.make(OperatorApi, {
    transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(target.token)),
    baseUrl: target.origin,
  });
  yield* client.operator.rerunWorkflow({ payload: request }).pipe(
    Effect.timeout("30 seconds"),
    Effect.mapError(({ message }) => OperatorCommandError.make({ message })),
  );
  yield* Console.log(
    `Requested a rerun of https://github.com/${request.repository}/actions/runs/${request.workflowRunId}`,
  );
});
