import { type CreateIssue, CreatedIssue } from "@usine/api/board";
import type { LoadedInstance } from "@usine/config/instance";
import type { AccessDenied } from "@usine/core/access";
import { jsonKey } from "@usine/core/json-key";
import type { EnginePersistenceError } from "@usine/engine/engine";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionWriter,
} from "@usine/engine/item-projection";
import type { GitHubError } from "@usine/github/identity";
import { GitHubIssueWriter } from "@usine/github/issue-writer";
import { gitHubItemKey, GitHubItemNumber } from "@usine/github/item";
import { gitHubPluginName, issueStreamName } from "@usine/github/items";
import { RefreshHint } from "@usine/plugin/source";
import { Effect, Option } from "effect";
import { CurrentInstance } from "../current-instance/current-instance.ts";
import { GitHubBackoff } from "../github-client/backoff.ts";
import { TriggerSources } from "../plugins/supervisor.ts";
import { type BoardReaders, prepareIssue } from "./board-move.ts";
import type {
  RepositoryNotInProjectError,
  BoardLaneNotFoundError,
  BoardLaneReadOnlyError,
} from "./errors.ts";
import type { TargetErrors, WriteTargets } from "./operations/declarations.ts";
import { authorizeWrite } from "./operations/resolution.ts";
import type { BackendUnavailableError } from "./setup.ts";

/** A failed access or destination check, or a failed GitHub write. */
export type CreateIssueError =
  | AccessDenied
  | RepositoryNotInProjectError
  | BoardLaneNotFoundError
  | BoardLaneReadOnlyError
  | BackendUnavailableError
  | EnginePersistenceError
  | GitHubError;

export const issueAction = <E extends TargetErrors & { readonly repository: never }>(
  targetsOf: (instance: LoadedInstance) => WriteTargets<E>,
  boardReaders: BoardReaders,
) =>
  Effect.gen(function* () {
    const instances = yield* CurrentInstance;
    const issues = yield* GitHubIssueWriter;
    const projections = yield* ItemProjectionWriter;
    const sources = yield* TriggerSources;
    const backoff = yield* GitHubBackoff;
    return Effect.fn("Operator.createIssue")(
      function* (input: CreateIssue) {
        const instance = yield* instances.get;
        yield* Effect.annotateCurrentSpan({ project: input.project, repository: input.repository });
        yield* authorizeWrite(targetsOf(instance), "createIssue", input);
        const {
          issue: { repository },
          labels,
        } = yield* prepareIssue(boardReaders, instance, input);
        const payload = yield* backoff.observe(
          issues.create(repository, { title: input.title, body: input.body, labels }),
        );
        const number = GitHubItemNumber.make(payload.number);
        const itemKey = gitHubItemKey(repository, number);
        yield* Effect.annotateCurrentSpan({ item: number });
        const projection = ItemProjection.make({
          itemKey,
          repository: Option.some(repository),
          source: gitHubPluginName,
          stream: issueStreamName,
          ordinal: number,
          contentHash: ItemContentHash.make(jsonKey(["created", itemKey, payload.updatedAt])),
          payload,
        });
        yield* projections.upsert(projection).pipe(
          Effect.matchEffect({
            onFailure: (error) =>
              Effect.logWarning(
                "GitHub created the issue but the board update failed. A refresh will retry the update",
                {
                  repository,
                  item: number,
                  errorTag: error._tag,
                  operation: error.operation,
                },
              ),
            onSuccess: () =>
              Effect.logInfo("Recorded new GitHub issue on the board", {
                repository,
                item: number,
                labels: payload.labels.nodes.map(({ name }) => name),
              }),
          }),
          Effect.ensuring(
            sources
              .refreshStream(
                issueStreamName,
                RefreshHint.Item({ repository, stream: issueStreamName, item: itemKey }),
              )
              .pipe(
                Effect.catchTag("SourceHandlerError", (error) =>
                  Effect.logWarning("Issue refresh unavailable. Polling will evaluate the issue", {
                    repository,
                    item: number,
                    reason: error.reason,
                    message: error.message,
                  }),
                ),
              ),
          ),
        );
        return CreatedIssue.make({ repository, number, url: payload.url });
      },
      Effect.tapError((error) =>
        Effect.logWarning("Issue creation failed", {
          errorTag: error._tag,
          message: error.message,
        }),
      ),
    );
  });
