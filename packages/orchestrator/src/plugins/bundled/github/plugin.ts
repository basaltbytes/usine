import { GitHubItemKey } from "@usine/core/item";
import type { RepositoryName } from "@usine/core/repository";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { GitHubIdentity } from "@usine/github/identity";
import { ChangedIssue, ChangedPullRequest, GitHubPolling } from "@usine/github/polling";
import { definePlugin, PluginError } from "@usine/plugin";
import { type PluginCursors, type PluginFailures, SecretId } from "@usine/plugin/host";
import { Operations } from "@usine/plugin/operation";
import { RefreshHint, Sources, type TriggerIntake } from "@usine/plugin/source";
import { MAX_WEBHOOK_BODY, type WebhookDeclaration } from "@usine/plugin/webhook";
import { Context, DateTime, Effect, Layer, Option, Ref, Schema } from "effect";
import { CurrentInstance } from "../../../current-instance/current-instance.ts";
import { gitHubApproval } from "./approval.ts";
import { gitHubCurrent } from "./current.ts";
import { gitHubDelivered } from "./delivered.ts";
import { gitHubLabels } from "./labels.ts";
import { gitHubMessages } from "./messages.ts";
import { WebhookDeliveries } from "./polling/deliveries.ts";
import { PollingTriggers } from "./polling/polling.ts";
import { gitHubPluginName, gitHubSourceStreams } from "./source.ts";
import { githubStreams, pullRequestSource } from "./streams.ts";
import { WebhookHealth } from "./webhooks.ts";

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

/**
 * The secret that verifies the GitHub App's webhook deliveries. The server reads it from
 * `USINE_GITHUB_WEBHOOK_SECRET` until #1639 maps plugin secrets.
 */
const gitHubWebhookSecret = SecretId.make("webhook_secret");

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
    const health = yield* WebhookHealth;
    const instances = yield* CurrentInstance;
    const identity = yield* GitHubIdentity;
    const projections = yield* ItemProjectionReader;
    const github = yield* GitHubPolling;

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
        yield* Effect.logInfo("Hinted item unknown; refreshing its repository", {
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

    // The intake's `signal`, which the source receives when it runs.
    const intake = yield* Ref.make(Option.none<TriggerIntake["signal"]>());
    const signal = (repository: RepositoryName) =>
      Ref.get(intake).pipe(
        Effect.flatMap(
          Option.match({ onNone: () => Effect.void, onSome: (record) => record(repository) }),
        ),
      );

    return {
      source: Option.some({
        streams: gitHubSourceStreams,
        run: (context) =>
          Ref.set(intake, Option.some(context.intake.signal)).pipe(
            Effect.andThen(
              Effect.all(
                [polling.run(instances), deliveries.run(instances, context.intake.signal)],
                { concurrency: "unbounded", discard: true },
              ),
            ),
            Effect.andThen(Effect.never),
          ),
        current: Option.some(gitHubCurrent(github)),
        labels: Option.some(gitHubLabels),
        approval: Option.some(gitHubApproval(identity.kind)),
        refresh,
        delivered: Option.some(
          gitHubDelivered({
            instances,
            health,
            signal,
            refresh: (repository) => refresh(RefreshHint.Repository({ repository })),
          }),
        ),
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
  secrets: [
    {
      id: gitHubWebhookSecret,
      description: "The GitHub App's webhook secret, which signs each delivery",
      required: false,
    },
  ],
  // The source reaches GitHub through the orchestrator's clients, not `PluginHttp`.
  egress: [],
  uses: [],
  streams: githubStreams,
  factoryEvents: [],
  messages: gitHubMessages,
  webhook: Option.some(gitHubWebhook),
  operations: [],
  checkSettings: Option.none(),
  layer: Layer.unwrap(
    Effect.gen(function* () {
      const access = yield* Effect.serviceOption(GitHubSourceAccess);
      if (Option.isNone(access)) {
        return yield* PluginError.make({
          message: "The github plugin runs only in the usine server, which lends it its services",
        });
      }
      return gitHubSource.pipe(
        Layer.provide(Layer.succeedContext(access.value.context)),
        Layer.merge(Operations.none),
      );
    }),
  ),
});
