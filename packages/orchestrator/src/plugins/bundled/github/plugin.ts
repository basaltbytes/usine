import { GitHubItemKey } from "@usine/core/item";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { GitHubIdentity } from "@usine/github/identity";
import { ChangedIssue, ChangedPullRequest } from "@usine/github/polling";
import { definePlugin, PluginError } from "@usine/plugin";
import type { PluginCursors, PluginFailures } from "@usine/plugin/host";
import { CurrentItem, type RefreshHint, Sources } from "@usine/plugin/source";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { CurrentInstance } from "../../../current-instance/current-instance.ts";
import { gitHubApproval } from "./approval.ts";
import { gitHubLabels } from "./labels.ts";
import { gitHubMessages } from "./messages.ts";
import { WebhookDeliveries } from "./polling/deliveries.ts";
import { PollingTriggers } from "./polling/polling.ts";
import { gitHubPluginName, gitHubSourceStreams } from "./source.ts";
import { githubStreams, pullRequestSource } from "./streams.ts";

/**
 * The settings of the `github` plugin: how often it polls, in seconds, and where webhook hints
 * come from. Until #1639 stores plugin settings, the server gives it `settings.poll_interval` and
 * `webhooks.mode`.
 */
export const GitHubSettings = Schema.Struct({
  pollInterval: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  webhooks: Schema.Literals(["off", "deliveries", "endpoint"]),
}).pipe(Schema.encodeKeys({ pollInterval: "poll_interval" }));

export type GitHubSettings = typeof GitHubSettings.Type;

const decodeItemKey = Schema.decodeUnknownOption(GitHubItemKey);

/** The GitHub source: polling, webhook delivery hints, and its handlers. */
const gitHubSource = Layer.effect(
  Sources,
  Effect.gen(function* () {
    const polling = yield* PollingTriggers;
    const deliveries = yield* WebhookDeliveries;
    const instances = yield* CurrentInstance;
    const identity = yield* GitHubIdentity;
    const projections = yield* ItemProjectionReader;

    // An item hint fetches the issue or the pull request that the core last stored; an item it
    // never stored, or whose key isn't a GitHub item key, refreshes its repository.
    const refresh = Effect.fn("GitHubSource.refresh")(function* (hint: RefreshHint) {
      yield* Effect.annotateCurrentSpan({ hint: hint._tag, repository: hint.repository });
      if (hint._tag === "Repository") return yield* polling.hint(hint.repository);
      const number = Option.map(decodeItemKey(hint.item), ([, , value]) => value);
      const stored = yield* projections.get(hint.item).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Could not read the hinted item; refreshing its repository", {
            repository: hint.repository,
            item: hint.item,
            message: error.message,
          }),
        ),
        Effect.orElseSucceed(Option.none),
      );
      if (Option.isNone(number) || Option.isNone(stored)) {
        yield* Effect.logDebug("Hinted item unknown; refreshing its repository", {
          repository: hint.repository,
          item: hint.item,
        });
        return yield* polling.hint(hint.repository);
      }
      const changed = { number: number.value, updatedAt: yield* DateTime.now };
      yield* polling.hint(
        hint.repository,
        stored.value.source === pullRequestSource
          ? ChangedPullRequest.make(changed)
          : ChangedIssue.make(changed),
      );
    });

    return {
      source: Option.some({
        streams: gitHubSourceStreams,
        run: () =>
          Effect.all([polling.run(instances), deliveries.run(instances)], {
            concurrency: "unbounded",
            discard: true,
          }).pipe(Effect.andThen(Effect.never)),
        // Step 6 of #1635 reads the item from GitHub; until then a recheck can't tell.
        current: Option.some(() =>
          Effect.succeed(
            CurrentItem.Unknown({ reason: "The GitHub source doesn't read items yet" }),
          ),
        ),
        labels: Option.some(gitHubLabels),
        approval: Option.some(gitHubApproval(identity.kind)),
        refresh,
      }),
    };
  }),
).pipe(Layer.provide(WebhookDeliveries.layer.pipe(Layer.provideMerge(PollingTriggers.layer))));

/** The orchestrator's services that the GitHub source reads besides its host services. */
export type GitHubSourceServices = Exclude<
  Layer.Services<typeof gitHubSource>,
  PluginCursors | PluginFailures
>;

/**
 * The orchestrator's own services, which the GitHub source keeps using until #1644 moves it to
 * its package: the GitHub clients, the CI reconcile at the start of its cycle, the engine, and the
 * current instance. Only the composition root provides it.
 */
export class GitHubSourceAccess extends Context.Service<
  GitHubSourceAccess,
  { readonly context: Context.Context<GitHubSourceServices> }
>()("@usine/orchestrator/plugins/bundled/github/plugin/GitHubSourceAccess") {
  /** Captures the services that the GitHub source reads. */
  static readonly layer = Layer.effect(
    GitHubSourceAccess,
    Effect.map(Effect.context<GitHubSourceServices>(), (context) => ({ context })),
  );
}

/** The bundled `github` plugin: the `github.issue` and `github.pr` streams and their source. */
export const gitHubPlugin = definePlugin<GitHubSettings>({
  name: gitHubPluginName,
  settings: GitHubSettings,
  secrets: [],
  // The source reaches GitHub through the orchestrator's clients, not `PluginHttp`.
  egress: [],
  uses: [],
  streams: githubStreams,
  factoryEvents: [],
  messages: gitHubMessages,
  layer: Layer.unwrap(
    Effect.gen(function* () {
      const access = yield* Effect.serviceOption(GitHubSourceAccess);
      if (Option.isNone(access)) {
        return yield* PluginError.make({
          message: "The github plugin runs only in the usine server, which lends it its services",
        });
      }
      return gitHubSource.pipe(Layer.provide(Layer.succeedContext(access.value.context)));
    }),
  ),
});
