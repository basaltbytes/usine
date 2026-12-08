import { RepositoryName, splitRepositoryName } from "@usine/core/repository";
import { ItemNumber } from "@usine/core/item";
import { type Brand, Clock, Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { GitHubIdentity } from "./identity/identity.ts";
import { API_ROOT, authorized, invalidResponse, statusError, transportError } from "./http.ts";
import type { GitHubError } from "./error.ts";

const LabelResponse = Schema.Array(Schema.Struct({ name: Schema.NonEmptyString }));
const IssueResponse = Schema.Struct({ number: ItemNumber, html_url: Schema.NonEmptyString });
const LabelNames = Schema.Array(Schema.NonEmptyString).check(Schema.isUnique());

/** The labels to add and remove on one item; other labels are unchanged. */
export class ItemLabelMutation extends Schema.Class<
  ItemLabelMutation,
  Brand.Brand<"@usine/github/item-writer/ItemLabelMutation">
>("@usine/github/ItemLabelMutation")({
  /** Unique labels to add before removing labels. */
  add: LabelNames,
  /** Unique labels to remove after additions; labels already absent are ignored. */
  remove: LabelNames,
}) {}

const labelsUrl = (repository: RepositoryName, item: number): string => {
  const { name, owner } = splitRepositoryName(repository);
  return `${API_ROOT}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${item}/labels`;
};

const issuesUrl = (repository: RepositoryName): string => {
  const { name, owner } = splitRepositoryName(repository);
  return `${API_ROOT}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues`;
};

const labelUrl = (repository: RepositoryName, item: number, label: string): string =>
  `${labelsUrl(repository, item)}/${encodeURIComponent(label)}`;

/** Label writes on GitHub items, used when the board moves a card between lanes. */
export class GitHubItemWriter extends Context.Service<
  GitHubItemWriter,
  {
    /**
     * Applies `mutation` to the issue or pull request numbered `item` in `repository`, adding
     * labels before removing them. Keeps unrelated labels and ignores a 404 for a removal.
     * Returns the label names from the last successful response. Writes are sequential and
     * can be partially applied if a later request fails; callers should refresh the item.
     */
    readonly updateLabels: (
      repository: RepositoryName,
      item: ItemNumber,
      mutation: ItemLabelMutation,
    ) => Effect.Effect<ReadonlyArray<string>, GitHubError>;
    readonly createIssue: (
      repository: RepositoryName,
      issue: {
        readonly title: string;
        readonly body: string;
        readonly labels: ReadonlyArray<string>;
      },
    ) => Effect.Effect<{ readonly number: ItemNumber; readonly url: string }, GitHubError>;
  }
>()("@usine/github/item-writer/GitHubItemWriter") {
  /** Provides item label writes through the HTTP client with the GitHub identity's token. */
  static readonly layer: Layer.Layer<
    GitHubItemWriter,
    never,
    GitHubIdentity | HttpClient.HttpClient
  > = Layer.effect(
    GitHubItemWriter,
    Effect.gen(function* () {
      const identity = yield* GitHubIdentity;
      const http = yield* HttpClient.HttpClient;

      const send = Effect.fn("GitHubItemWriter.sendLabelUpdate")(function* (
        request: HttpClientRequest.HttpClientRequest,
      ) {
        return yield* http
          .execute(request)
          .pipe(Effect.mapError((error) => transportError("update-item-labels", error)));
      });

      const decode = (response: HttpClientResponse.HttpClientResponse) =>
        HttpClientResponse.schemaBodyJson(LabelResponse)(response).pipe(
          Effect.mapError((error) => invalidResponse("update-item-labels", error.message)),
        );

      return {
        updateLabels: Effect.fn("GitHubItemWriter.updateLabels")(function* (
          repository: RepositoryName,
          item: ItemNumber,
          mutation: ItemLabelMutation,
        ) {
          yield* Effect.annotateCurrentSpan({ repository, item });
          const token = yield* identity.token;
          let applied: typeof LabelResponse.Type = [];
          if (mutation.add.length > 0) {
            const addResponse = yield* send(
              HttpClientRequest.post(labelsUrl(repository, item)).pipe(
                HttpClientRequest.bodyJsonUnsafe({ labels: mutation.add }),
                authorized(token.value),
              ),
            );
            if (addResponse.status < 200 || addResponse.status >= 300) {
              const now = yield* Clock.currentTimeMillis;
              return yield* statusError("update-item-labels", addResponse, now);
            }
            applied = yield* decode(addResponse);
          }
          for (const label of mutation.remove) {
            const removeResponse = yield* send(
              HttpClientRequest.delete(labelUrl(repository, item, label)).pipe(
                authorized(token.value),
              ),
            );
            if (removeResponse.status === 404) {
              yield* Effect.logDebug("Item label was already absent", {
                repository,
                item,
                label,
              });
              continue;
            }
            if (removeResponse.status < 200 || removeResponse.status >= 300) {
              const observedAt = yield* Clock.currentTimeMillis;
              return yield* statusError("update-item-labels", removeResponse, observedAt);
            }
            applied = yield* decode(removeResponse);
          }
          yield* Effect.logInfo("GitHub item labels updated", {
            repository,
            item,
            addedLabels: mutation.add.join(", "),
            removedLabels: mutation.remove.join(", "),
            labels: applied.map(({ name }) => name).join(", "),
          });
          return applied.map(({ name }) => name);
        }),
        createIssue: Effect.fn("GitHubItemWriter.createIssue")(function* (repository, issue) {
          yield* Effect.annotateCurrentSpan({ repository });
          const token = yield* identity.token;
          const response = yield* http
            .execute(
              HttpClientRequest.post(issuesUrl(repository)).pipe(
                HttpClientRequest.bodyJsonUnsafe(issue),
                authorized(token.value),
              ),
            )
            .pipe(Effect.mapError((error) => transportError("create-issue", error)));
          if (response.status < 200 || response.status >= 300) {
            const now = yield* Clock.currentTimeMillis;
            return yield* statusError("create-issue", response, now);
          }
          const created = yield* HttpClientResponse.schemaBodyJson(IssueResponse)(response).pipe(
            Effect.mapError((error) => invalidResponse("create-issue", error.message)),
          );
          yield* Effect.logInfo("GitHub issue created", {
            repository,
            item: created.number,
            labels: issue.labels.join(", "),
          });
          return { number: created.number, url: created.html_url };
        }),
      };
    }),
  );
}
