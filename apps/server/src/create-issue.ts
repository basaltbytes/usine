import { OperatorApi } from "@usine/api/operator";
import type { InstanceDirectory } from "@usine/core/instance";
import { Console, Effect } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import type { CreateIssueCommand } from "./cli.ts";
import { OperatorCommandError, operatorTarget } from "./instance/target.ts";

export const createIssue = Effect.fn("Cli.createIssue")(function* (
  directory: InstanceDirectory,
  { origin, request }: CreateIssueCommand,
) {
  const { project, ...payload } = request;
  yield* Effect.annotateCurrentSpan({ project, repository: payload.repository });
  const target = yield* operatorTarget(directory, origin);
  const client = yield* HttpApiClient.make(OperatorApi, {
    transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(target.token)),
    baseUrl: target.origin,
  });
  const issue = yield* client.operator.createIssue({ params: { project }, payload }).pipe(
    Effect.timeout("30 seconds"),
    Effect.mapError(({ message }) => OperatorCommandError.make({ message })),
  );
  yield* Console.log(issue.url);
});
