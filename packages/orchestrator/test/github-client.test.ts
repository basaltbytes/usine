import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import { GitHubItemNumber } from "@usine/github/item";
import { RepositoryLabel, RepositoryLabelColor, RepositoryLabelName } from "@usine/core/label";
import { HostServiceName } from "@usine/core/plugin";
import { RepositoryName } from "@usine/core/repository";
import {
  AppPermissionError,
  GitHubApiError,
  GitHubApp,
  GitHubRateLimitError,
  InstallationDiscoveryError,
  WebhookDelivery,
  WebhookDeliveryId,
} from "@usine/github/github-app";
import { GitHubIdentity, GitHubTokenUnavailableError } from "@usine/github/identity";
import { GitHubItemWriter, ItemLabelMutation } from "@usine/github/item-writer";
import { GitHubLabelWriter, NewRepositoryLabel } from "@usine/github/label-writer";
import * as lentModule from "@usine/github/plugin";
import { GitHubFacts, PluginGitHub } from "@usine/github/plugin";
import { GitHubPolling } from "@usine/github/polling";
import { GitHubRest } from "@usine/github/rest";
import { Sources } from "@usine/plugin/source";
import {
  Context,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Ref,
  Result,
  Schema,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { GitHubAccess } from "../src/github-access/github-access.ts";
import { GitHubBackoff } from "../src/github-client/backoff.ts";
import {
  gitHubHostServices,
  pluginGitHubLayer,
  repositoryRestUrl,
} from "../src/github-client/github-client.ts";
import { GitHubTokenRecord } from "../src/github-client/token.ts";
import { HostServices } from "../src/plugins/host/services.ts";
import { PluginSupervisor } from "../src/plugins/supervisor.ts";
import { fixedInstanceLayer } from "./support/current-instance.ts";
import { instanceWith, repository, supervisedRuntime, testPlugin } from "./plugins/support.ts";

const TOKEN = "ghs_lent-token-never-shown";
const unregistered = RepositoryName.make("other/secret");
/** Registered beside `repository`, which has the same owner. */
const sibling = RepositoryName.make("acme/web");
/** Unregistered repositories that share an owner, a name or a prefix with registered ones. */
const nearRegistered = [
  RepositoryName.make("acme/secret"),
  RepositoryName.make("acme/demo-private"),
  RepositoryName.make("other/demo"),
  RepositoryName.make("acme/we"),
];
const item = GitHubItemNumber.make(7);
const mutation = ItemLabelMutation.make({ add: [], remove: [] });
const newLabel = NewRepositoryLabel.make({
  name: RepositoryLabelName.make("usine"),
  color: Option.none(),
  description: Option.none(),
});

type GitHubFailure =
  | AppPermissionError
  | GitHubApiError
  | GitHubRateLimitError
  | GitHubTokenUnavailableError
  | InstallationDiscoveryError;

/**
 * A GitHub whose next answers fail with `failure` while it is set, and which records every request
 * that reaches it: the core's services and the HTTP requests that `GitHubRest` sends.
 */
const fakeGitHub = () => {
  const requests: Array<string> = [];
  let failure = Option.none<GitHubFailure>();
  const reply = <A>(request: string, value: A): Effect.Effect<A, GitHubFailure> =>
    Effect.suspend(() => {
      requests.push(request);
      return Option.match(failure, { onNone: () => Effect.succeed(value), onSome: Effect.fail });
    });
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(`${request.method} ${request.url} ${request.headers["authorization"] ?? ""}`);
      return HttpClientResponse.fromWeb(request, new Response("{}", { status: 404 }));
    }),
  );
  const services = Layer.mergeAll(
    Layer.mock(GitHubPolling)({
      itemLabels: (on, number) => reply(`itemLabels ${on}#${number}`, []),
    }),
    Layer.mock(GitHubItemWriter)({
      updateLabels: (on, number) => reply(`updateLabels ${on}#${number}`, []),
    }),
    Layer.mock(GitHubLabelWriter)({
      create: (on, label) =>
        reply(
          `create ${on} ${label.name}`,
          RepositoryLabel.make({
            name: label.name,
            color: RepositoryLabelColor.make("ededed"),
            description: Option.none(),
          }),
        ),
    }),
    GitHubRest.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, http))),
  );
  return {
    requests,
    fail: (next: Option.Option<GitHubFailure>) => {
      failure = next;
    },
    services,
  };
};

const identity = Layer.mock(GitHubIdentity)({
  kind: "personal",
  token: Effect.succeed({ value: Redacted.make(TOKEN) }),
});

/** Counts the access checks that requests ask for. */
const accessHints = (hints: Ref.Ref<number>) =>
  Layer.succeed(GitHubAccess)({
    latest: Effect.succeedNone,
    failure: Effect.succeedNone,
    check: Effect.die("this test never checks"),
    hint: Ref.update(hints, (count) => count + 1),
    explain: () => Effect.succeedNone,
  });

/**
 * Provides `PluginGitHub` over `github`, the instance's backoff and token record, and an access
 * check that counts its hints in `hints`, for an instance that registers `repository`.
 */
const clientLayer = (
  github: ReturnType<typeof fakeGitHub>,
  hints: Ref.Ref<number>,
  app: Layer.Layer<GitHubApp> | Layer.Layer<never> = Layer.empty,
) =>
  Effect.gen(function* () {
    // A second repository with the same owner, so that a guard that reads only the first entry,
    // or only the owner, doesn't pass.
    const config = yield* Schema.decodeEffect(UsineConfig)({
      version: 1,
      repos: [{ name: repository }, { name: sibling }],
    });
    const instance = LoadedInstance.make({ ...(yield* instanceWith([])), config });
    return pluginGitHubLayer.pipe(
      Layer.provideMerge(GitHubBackoff.layer),
      Layer.provideMerge(GitHubTokenRecord.layer),
      Layer.provide(github.services.pipe(Layer.provideMerge(identity))),
      Layer.provide(fixedInstanceLayer(instance)),
      Layer.provide(accessHints(hints)),
      Layer.provide(app),
    );
  });

/** Runs `test` with the client over a fake GitHub, which it receives with the hint count. */
const withClient = <A, E>(
  test: (
    github: ReturnType<typeof fakeGitHub>,
    hints: Ref.Ref<number>,
  ) => Effect.Effect<A, E, PluginGitHub | GitHubBackoff | GitHubTokenRecord>,
  app: Layer.Layer<GitHubApp> | Layer.Layer<never> = Layer.empty,
) =>
  Effect.gen(function* () {
    const github = fakeGitHub();
    const hints = yield* Ref.make(0);
    const layer = yield* clientLayer(github, hints, app);
    return yield* test(github, hints).pipe(Effect.provide(layer));
  });

const rateLimited = (retryAt: number) =>
  GitHubRateLimitError.make({
    operation: "fetch-item-labels",
    retryAt: DateTime.makeUnsafe(retryAt),
    message: "GitHub API rate limit exceeded",
  });

/** Whether `waiting` is still waiting after the scheduler ran every other fiber. */
const stillWaiting = <A, E>(waiting: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
    return waiting.pollUnsafe() === undefined;
  });

describe("PluginGitHub", () => {
  it.effect("refuses a repository outside the registry before GitHub receives a request", () =>
    withClient((github) =>
      Effect.gen(function* () {
        const client = yield* PluginGitHub;
        const refusals = yield* Effect.all([
          Effect.flip(client.polling.itemLabels(unregistered, item)),
          Effect.flip(client.items.updateLabels(unregistered, item, mutation)),
          Effect.flip(client.labels.create(unregistered, newLabel)),
          Effect.flip(client.rest(unregistered, HttpClientRequest.get("issues/7"))),
        ]);
        assert.deepStrictEqual(
          refusals.map(({ _tag }) => _tag),
          Array(4).fill("RepositoryNotRegisteredError"),
        );
        assert.deepStrictEqual(github.requests, []);

        // A repository beside a registered one, with the same owner or a similar name, is refused.
        for (const near of nearRegistered) {
          const refused = yield* Effect.flip(client.polling.itemLabels(near, item));
          assert.strictEqual(refused._tag, "RepositoryNotRegisteredError", near);
        }
        assert.deepStrictEqual(github.requests, []);

        // Every registered repository matches, without case.
        yield* client.polling.itemLabels(RepositoryName.make("ACME/Demo"), item);
        yield* client.polling.itemLabels(sibling, item);
        assert.deepStrictEqual(github.requests, [
          "itemLabels ACME/Demo#7",
          "itemLabels acme/web#7",
        ]);
      }),
    ),
  );

  it.effect("sends a REST path under the repository's root with the identity's token", () =>
    withClient((github) =>
      Effect.gen(function* () {
        const client = yield* PluginGitHub;
        const response = yield* client.rest(
          repository,
          HttpClientRequest.post("issues/7/comments"),
        );
        assert.strictEqual(response.status, 404);
        assert.deepStrictEqual(github.requests, [
          `POST https://api.github.com/repos/acme/demo/issues/7/comments Bearer ${TOKEN}`,
        ]);
      }),
    ),
  );

  it.effect("refuses an absolute URL and a path that leaves the repository's root", () =>
    withClient((github) =>
      Effect.gen(function* () {
        const client = yield* PluginGitHub;
        for (const path of [
          "https://evil.example/collect",
          "https://api.github.com/repos/other/secret/issues",
          "//evil.example/collect",
          "/repos/other/secret/issues",
          "../../other/secret/issues",
          "issues/../../../other/secret",
          "%2e%2e/%2E%2E/other/secret",
          "..%2f..%2fother/secret",
          "..\\..\\other\\secret",
        ]) {
          const refused = yield* Effect.flip(client.rest(repository, HttpClientRequest.get(path)));
          assert.strictEqual(refused._tag, "GitHubApiError", path);
        }
        assert.deepStrictEqual(github.requests, []);
        assert.deepStrictEqual(
          repositoryRestUrl(repository, "pulls/3/reviews?per_page=100"),
          Result.succeed("https://api.github.com/repos/acme/demo/pulls/3/reviews?per_page=100"),
        );
      }),
    ),
  );

  it.effect("delays a plugin after a rate limit of the core's request, and the reverse", () =>
    withClient((github) =>
      Effect.gen(function* () {
        const client = yield* PluginGitHub;
        const backoff = yield* GitHubBackoff;

        // A merge or a CI read of the core is rate limited until 60 seconds.
        yield* Effect.flip(backoff.observe(Effect.fail(rateLimited(60_000))));
        const plugin = yield* Effect.forkChild(client.awaitBackoff);
        const pluginWaits = yield* stillWaiting(plugin);
        assert.isTrue(pluginWaits);
        yield* TestClock.adjust("60 seconds");
        yield* Fiber.join(plugin);

        // A plugin's request is rate limited until 180 seconds: the core waits too.
        github.fail(Option.some(rateLimited(180_000)));
        yield* Effect.flip(client.polling.itemLabels(repository, item));
        const until = yield* backoff.until;
        assert.strictEqual(until, 180_000);
        const core = yield* Effect.forkChild(backoff.awaitBackoff);
        const coreWaits = yield* stillWaiting(core);
        assert.isTrue(coreWaits);
        yield* TestClock.adjust("2 minutes");
        yield* Fiber.join(core);
      }),
    ),
  );

  it.effect("asks for an access check when GitHub refuses a plugin's request", () =>
    withClient((github, hints) =>
      Effect.gen(function* () {
        const client = yield* PluginGitHub;
        github.fail(
          Option.some(
            GitHubApiError.make({
              operation: "update-item-labels",
              status: Option.some(403),
              message: "GitHub returned HTTP status 403",
            }),
          ),
        );
        yield* Effect.flip(client.items.updateLabels(repository, item, mutation));
        const afterRefusal = yield* Ref.get(hints);
        assert.strictEqual(afterRefusal, 1);

        // A REST answer of 404 is a refusal too.
        yield* client.rest(repository, HttpClientRequest.get("issues/7"));
        const afterNotFound = yield* Ref.get(hints);
        assert.strictEqual(afterNotFound, 2);

        // A server error isn't.
        github.fail(
          Option.some(
            GitHubApiError.make({
              operation: "update-item-labels",
              status: Option.some(500),
              message: "GitHub returned HTTP status 500",
            }),
          ),
        );
        yield* Effect.flip(client.items.updateLabels(repository, item, mutation));
        const afterServerError = yield* Ref.get(hints);
        assert.strictEqual(afterServerError, 2);

        // The App's installation and permissions refuse requests too.
        github.fail(
          Option.some(
            InstallationDiscoveryError.make({
              reason: "missing",
              message: "The GitHub App has no installation",
            }),
          ),
        );
        yield* Effect.flip(client.items.updateLabels(repository, item, mutation));
        const afterNoInstallation = yield* Ref.get(hints);
        assert.strictEqual(afterNoInstallation, 3);
        github.fail(
          Option.some(
            AppPermissionError.make({
              missing: ["issues:write"],
              message: "The GitHub App's installation lacks issues:write",
            }),
          ),
        );
        yield* Effect.flip(client.items.updateLabels(repository, item, mutation));
        const afterMissingPermission = yield* Ref.get(hints);
        assert.strictEqual(afterMissingPermission, 4);
      }),
    ),
  );

  it.effect("gives the newest delivery of a read, and none for a read with nothing new", () => {
    // The App's only delivery is a ping, which names no repository.
    const ping = WebhookDelivery.make({
      id: WebhookDeliveryId.make("5"),
      event: "ping",
      repositoryId: Option.none(),
    });
    const app = Layer.mock(GitHubApp)({
      deliveries: (after) =>
        Effect.succeed(
          [ping].filter(({ id }) => Option.isNone(after) || BigInt(id) > BigInt(after.value)),
        ),
    });
    return withClient(
      () =>
        Effect.gen(function* () {
          const client = yield* PluginGitHub;
          assert.isTrue(Option.isSome(client.app));
          if (Option.isNone(client.app)) return;
          const first = yield* client.app.value.deliveries(Option.none());
          assert.deepStrictEqual(first, { deliveries: [], newest: Option.some(ping.id) });
          const next = yield* client.app.value.deliveries(Option.some(ping.id));
          assert.deepStrictEqual(next, { deliveries: [], newest: Option.none() });
        }),
      app,
    );
  });

  it.effect("records the token's failure until a request gets a token", () =>
    withClient((github) =>
      Effect.gen(function* () {
        const client = yield* PluginGitHub;
        const tokens = yield* GitHubTokenRecord;
        const signedOut = (message: string) =>
          GitHubTokenUnavailableError.make({ source: "gh", reason: "gh-signed-out", message });

        yield* TestClock.adjust("1 minute");
        github.fail(Option.some(signedOut("Run gh auth login.")));
        yield* Effect.flip(client.labels.create(repository, newLabel));
        yield* TestClock.adjust("1 minute");
        github.fail(Option.some(signedOut("Run gh auth login again.")));
        yield* Effect.flip(client.polling.itemLabels(repository, item));
        const recorded = yield* tokens.current;
        assert.deepStrictEqual(
          Option.map(recorded, ({ message, since }) => [message, DateTime.toEpochMillis(since)]),
          Option.some(["Run gh auth login again.", 60_000]),
        );

        // A refused repository sends nothing, so it doesn't clear the record.
        github.fail(Option.none());
        yield* Effect.flip(client.polling.itemLabels(unregistered, item));
        const afterRefusal = yield* tokens.current;
        assert.isTrue(Option.isSome(afterRefusal));

        yield* client.polling.itemLabels(repository, item);
        const afterToken = yield* tokens.current;
        assert.isTrue(Option.isNone(afterToken));
      }),
    ),
  );

  it.effect("gives no token: no export and no member of the client holds it", () =>
    withClient(() =>
      Effect.gen(function* () {
        assert.deepStrictEqual(Object.keys(lentModule).sort(), [
          "GitHubFacts",
          "PluginGitHub",
          "RepositoryDelivery",
          "RepositoryNotRegisteredError",
        ]);
        const client = yield* PluginGitHub;
        assert.deepStrictEqual(Object.keys(client).sort(), [
          "app",
          "awaitBackoff",
          "defer",
          "items",
          "kind",
          "labels",
          "polling",
          "rest",
        ]);
        const members = [client, client.polling, client.items, client.labels];
        assert.isFalse(
          members.some((member) =>
            Object.values(member).some((value) => value === TOKEN || Redacted.isRedacted(value)),
          ),
        );
        assert.isTrue(Option.isNone(client.app));
      }),
    ),
  );

  it.effect("is the same client in every plugin that lists github", () =>
    Effect.gen(function* () {
      const github = fakeGitHub();
      const hints = yield* Ref.make(0);
      const layer = yield* clientLayer(github, hints);
      const client = yield* Effect.provide(Effect.service(PluginGitHub), layer);
      const services = yield* Effect.provide(
        Effect.service(HostServices),
        gitHubHostServices.pipe(Layer.provide(Layer.succeed(PluginGitHub, client))),
      );
      const lent = yield* Ref.make<ReadonlyArray<PluginGitHub["Service"]>>([]);
      const done = yield* Deferred.make<void>();
      const borrowing = (name: string) =>
        testPlugin<PluginGitHub>(name, {
          uses: [HostServiceName.make("github")],
          layer: Layer.effect(
            Sources,
            Effect.gen(function* () {
              const borrowed = yield* PluginGitHub;
              const all = yield* Ref.updateAndGet(lent, (current) => [...current, borrowed]);
              if (all.length === 2) yield* Deferred.succeed(done, undefined);
              return { source: Option.none() };
            }),
          ),
        });
      const instance = yield* instanceWith([]);
      const { layer: runtime } = supervisedRuntime(
        [borrowing("first"), borrowing("second")],
        instance,
        services.entries,
      );
      yield* Effect.gen(function* () {
        yield* Effect.forkScoped((yield* PluginSupervisor).run);
        yield* Deferred.await(done);
      }).pipe(Effect.provide(runtime), Effect.scoped);
      const [first, second] = yield* Ref.get(lent);
      assert.strictEqual(first, client);
      assert.strictEqual(second, client);
    }),
  );

  it.effect("gives a settings check the kind of the identity that the candidate sets", () =>
    Effect.gen(function* () {
      const github = fakeGitHub();
      const hints = yield* Ref.make(0);
      const layer = yield* clientLayer(github, hints);
      const { entries } = yield* Effect.provide(
        Effect.service(HostServices),
        gitHubHostServices.pipe(Layer.provide(layer)),
      );
      const [entry] = entries;
      assert(entry !== undefined);
      assert.strictEqual(entry.name, "github");
      const { config } = yield* instanceWith([]);
      const kinds = yield* Effect.forEach(["app", "personal"] as const, (kind) =>
        Effect.gen(function* () {
          const facts = yield* Option.getOrThrow(entry.facts).compute({
            ...config,
            github: { identity: kind },
          });
          return Context.getOrUndefined(facts, GitHubFacts)?.kind;
        }),
      );
      assert.deepStrictEqual(kinds, ["app", "personal"]);
    }),
  );
});
