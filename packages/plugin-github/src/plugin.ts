export { gitHubLabelHandler } from "./effects/labels.ts";
import { labelSpec, labelPlan, labelHandlers } from "./effects/labels.ts";
import { ItemRef } from "@usine/core/item";
import { GitHubItemKey } from "@usine/github/item";
import { HostServiceName } from "@usine/core/plugin";
import type { RepositoryName } from "@usine/core/repository";
import {
  gitHubPluginName,
  gitHubPullRequest,
  payloadLabels,
  pullRequestStreamName,
} from "@usine/github/items";
import { type GitHubFacts, PluginGitHub } from "@usine/github/plugin";
import { ChangedIssue, ChangedPullRequest } from "@usine/github/polling";
import { definePlugin } from "@usine/plugin";
import { Operations } from "@usine/plugin/operation";
import { RefreshHint, type SourceContext, Sources } from "@usine/plugin/source";
import {
  MAX_WEBHOOK_BODY,
  type WebhookDeclaration,
  type WebhookDelivery,
} from "@usine/plugin/webhook";
import { DateTime, Effect, Layer, Option, Ref, Schema } from "effect";
import { gitHubApproval } from "./approval.ts";
import { gitHubCurrent } from "./current.ts";
import { gitHubDelivered } from "./delivered.ts";
import { gitHubMessages } from "./messages.ts";
import { WebhookDeliveries } from "./polling/deliveries.ts";
import { PollingTriggers } from "./polling/polling.ts";
import { checkGitHubSettings, GitHubSettings, gitHubWebhookSecret } from "./settings.ts";
import { gitHubSourceStreams } from "./source.ts";
import { githubStreams } from "./streams.ts";
import { WebhookEndpoint } from "./webhook-endpoint.ts";

const decodeItemKey = Schema.decodeUnknownOption(GitHubItemKey);

/** GitHub signs each delivery's body with HMAC-SHA256 in `x-hub-signature-256`. */
const gitHubWebhook: WebhookDeclaration = {
  signature: {
    scheme: "hmac-sha256",
    header: "x-hub-signature-256",
    prefix: Option.some("sha256="),
    secret: gitHubWebhookSecret,
  },
  maxBody: MAX_WEBHOOK_BODY,
};

/** The GitHub source: polling, webhook deliveries and their hints, and its handlers. */
const gitHubSource = Layer.effect(
  Sources,
  Effect.gen(function* () {
    const polling = yield* PollingTriggers;
    const deliveries = yield* WebhookDeliveries;
    const endpoint = yield* WebhookEndpoint;
    const github = yield* PluginGitHub;

    // An item hint fetches the issue or the pull request of its stream; a key that isn't a GitHub
    // item key refreshes its repository.
    const refresh = Effect.fn("GitHubSource.refresh")(function* (hint: RefreshHint) {
      yield* Effect.annotateCurrentSpan({ hint: hint._tag, repository: hint.repository });
      if (hint._tag === "Repository") return yield* polling.hint(hint.repository);
      const number = Option.map(decodeItemKey(hint.item), ([, , value]) => value);
      if (Option.isNone(number)) {
        yield* Effect.logInfo("Hinted item isn't a GitHub item; refreshing its repository", {
          repository: hint.repository,
          item: hint.item,
        });
        return yield* polling.hint(hint.repository);
      }
      const changed = { number: number.value, updatedAt: yield* DateTime.now };
      yield* polling.hint(
        hint.repository,
        hint.stream === pullRequestStreamName
          ? ChangedPullRequest.make(changed)
          : ChangedIssue.make(changed),
      );
    });

    // The context that the source receives when it runs, and the registered repositories of its
    // last subscriptions read, which a delivery reads within its time limit.
    const running = yield* Ref.make(Option.none<SourceContext>());
    const registered = yield* Ref.make(Option.none<ReadonlyArray<RepositoryName>>());
    const remember = (context: SourceContext): SourceContext => ({
      ...context,
      subscriptions: context.subscriptions.pipe(
        Effect.tap(({ repositories }) =>
          Ref.set(registered, Option.some(repositories.map(({ repository }) => repository))),
        ),
      ),
    });
    const signal = (repository: RepositoryName) =>
      Ref.get(running).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (context) => context.intake.signal(repository),
          }),
        ),
      );
    const registeredRepositories = Effect.gen(function* () {
      const known = yield* Ref.get(registered);
      if (Option.isSome(known)) return known.value;
      const context = yield* Ref.get(running);
      if (Option.isNone(context)) return [];
      return yield* context.value.subscriptions.pipe(
        Effect.map(({ repositories }) => repositories.map(({ repository }) => repository)),
        Effect.catch((error) =>
          Effect.logWarning("Could not read the registered repositories for a delivery", {
            message: error.message,
          }).pipe(Effect.as([])),
        ),
      );
    });

    return {
      source: Option.some({
        streams: gitHubSourceStreams,
        describe: (key, stream) => {
          const item = decodeItemKey(key);
          const base = { key, stream, source: gitHubPluginName };
          if (Option.isNone(item)) return ItemRef.make({ ...base, label: key, url: Option.none() });
          const [, repo, number] = item.value;
          const path = stream === pullRequestStreamName ? "pull" : "issues";
          return ItemRef.make({
            ...base,
            label: `${repo}#${number}`,
            url: Option.some(new URL(`https://github.com/${repo}/${path}/${number}`)),
          });
        },
        run: (context) => {
          const tracked = remember(context);
          return Ref.set(running, Option.some(tracked)).pipe(
            Effect.andThen(
              Effect.all([polling.run(tracked), deliveries.run(tracked.intake.signal)], {
                concurrency: "unbounded",
                discard: true,
              }),
            ),
            Effect.andThen(Effect.never),
          );
        },
        current: Option.some(gitHubCurrent(github.polling)),
        labels: Option.some(payloadLabels),
        approval: Option.some(gitHubApproval(github.kind)),
        pullRequest: gitHubPullRequest,
        refresh,
        // Only the endpoint mode takes deliveries; in the others, the server answers 404 before
        // it reads the body.
        delivered: endpoint.active
          ? Option.some((delivery: WebhookDelivery) =>
              endpoint.received.pipe(
                Effect.andThen(
                  gitHubDelivered({
                    registered: registeredRepositories,
                    signal,
                    refresh: (repository) => refresh(RefreshHint.Repository({ repository })),
                  })(delivery),
                ),
              ),
            )
          : Option.none(),
      }),
    };
  }),
).pipe(
  Layer.provide(
    WebhookDeliveries.layer.pipe(
      Layer.provideMerge(PollingTriggers.layer),
      Layer.provideMerge(WebhookEndpoint.layer),
    ),
  ),
);

/**
 * The `github` plugin: the `github.issue` and `github.pr` streams and their source, which reaches
 * GitHub only through the `github` host service.
 */
export const gitHubPlugin = definePlugin<GitHubSettings, PluginGitHub, GitHubFacts>({
  name: gitHubPluginName,
  settings: GitHubSettings,
  secrets: [
    {
      id: gitHubWebhookSecret,
      description:
        "The GitHub App's webhook secret, which signs each delivery; required with webhooks.mode: endpoint",
      required: false,
    },
  ],
  // The source reaches GitHub through the `github` host service, not `PluginHttp`.
  egress: [],
  uses: [HostServiceName.make("github")],
  streams: githubStreams,
  factoryEvents: [],
  messages: gitHubMessages,
  webhook: Option.some(gitHubWebhook),
  operations: [],
  effects: [{ ...labelSpec, plan: labelPlan }],
  checkSettings: Option.some(checkGitHubSettings),
  layer: Layer.mergeAll(gitHubSource, Operations.none, labelHandlers),
});

export default gitHubPlugin;

export { gitHubApproval } from "./approval.ts";
export { gitHubCurrent } from "./current.ts";
export { gitHubDelivered } from "./delivered.ts";
export { checkGitHubSettings, GitHubSettings, GitHubWebhooks } from "./settings.ts";
export { gitHubSourceStreams } from "./source.ts";
export {
  githubStreams,
  issueEnvironment,
  issueStream,
  pullRequestEnvironment,
  pullRequestStream,
} from "./streams.ts";
