import { assert, describe, it } from "@effect/vitest";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { AgentName, AgentPersona } from "@usine/core/agent";
import { GitHubLabelName } from "@usine/core/label";
import { RepositoryName } from "@usine/core/repository";
import { StepName } from "@usine/core/step";
import { AgentFile } from "@usine/config/agent";
import { Trigger } from "@usine/config/stream";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile, PromptTemplate } from "@usine/config/loop";
import { LoopName } from "@usine/core/loop";
import { Selector } from "@usine/config/selector";
import { UsineConfig } from "@usine/config/factory";
import { Source } from "@usine/expression/expression-engine";
import { GitHubLabelWriter } from "@usine/github/label-writer";
import { GitHubApiError, GitHubRateLimitError } from "@usine/github/github-app";
import {
  EntityTag,
  RepositoryLabel,
  RepositoryLabelCatalog,
  RepositoryLabelColor,
  RepositoryLabelName,
  RepositoryLabelsNotModified,
  RepositoryNotModified,
  GitHubPolling,
} from "@usine/github/polling";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import { TestPolling } from "./support/polling.ts";
import { memoryCursorStore, pollingTestLayer, unmovedBaseRefHead } from "./support/polling.ts";
import { issueStream } from "./support/streams.ts";
import { gitHubPluginName, labelNotCreatedCode } from "@usine/github/items";
import { sourceFailureNeeds } from "../src/operator/source-failures.ts";
import { labelPreflightFindings } from "../src/operator/label-findings.ts";
import { SourceFailures } from "../src/plugins/source/failures.ts";
import { sourceStateLayer } from "./support/intake.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const agent = AgentFile.make({
  name: AgentName.make("developer"),
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-5.6-sol"),
  effort: "high",
  persona: AgentPersona.make("Implement the issue."),
});
const loop = LoopFile.make({
  name: LoopName.make("usine/start-dev"),
  trigger: Trigger.make({ on: issueStream.name, if: Source.make("true") }),
  selector: Option.some(Selector.make({ repos: Option.some([repository]), tags: Option.none() })),
  approval: "required",
  step: StepName.make("run"),
  agent: agent.name,
  body: PromptTemplate.make("Implement it."),
});
const config = Schema.decodeEffect(UsineConfig)({
  version: 2,
  repos: [{ name: repository }],
  projects: [
    {
      id: "usine",
      name: "usine",
      repositories: [repository],
      labels: [{ name: "ready", color: "A2EEEF" }],
    },
  ],
});
const instance = Effect.gen(function* () {
  const fixtureConfig = yield* config;
  return LoadedInstance.make({
    config: fixtureConfig,
    agents: [agent],
    invalidAgents: [],
    loops: [loop],
    quarantinedLoops: [],
    warnings: [],
  });
});
const emptyCatalog = RepositoryLabelCatalog.make({
  entityTag: Option.none(),
  labels: [],
});
const catalogEntityTag = EntityTag.make('W/"labels"');
const StoredCatalogEntityTag = Schema.Struct({ labelEntityTag: Schema.NullOr(Schema.String) });
const decodeStoredCatalogEntityTag = Schema.decodeUnknownEffect(StoredCatalogEntityTag);
/** Returns the catalog ETag each stored poll cursor sends next cycle. */
const storedCatalogEntityTags = (stored: ReadonlyMap<string, Schema.Json>) =>
  Effect.forEach([...stored.values()], (cursor) =>
    Effect.map(decodeStoredCatalogEntityTag(cursor), ({ labelEntityTag }) => labelEntityTag),
  );

describe("TestPolling label preflight", () => {
  it.effect("creates declarations before the first repository change poll", () => {
    const operations: Array<string> = [];
    const github: GitHubPolling["Service"] = {
      itemLabels: () => Effect.die("unused item labels"),
      baseRefHead: unmovedBaseRefHead,
      checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
      missingIssues: () => Effect.succeed([]),
      labels: () =>
        Effect.sync(() => {
          operations.push("catalog");
          return emptyCatalog;
        }),
      changes: (_repository, cursor) =>
        Effect.sync(() => {
          operations.push("changes");
          return RepositoryNotModified.make({ cursor, nextPollAt: Option.none() });
        }),
      snapshot: () => Effect.die("an unchanged repository has no snapshots"),
    };
    const writer: GitHubLabelWriter["Service"] = {
      create: (_repository, label) =>
        Effect.sync(() => {
          operations.push(`create:${label.name}`);
          return RepositoryLabel.make({
            name: label.name,
            color: Option.getOrElse(label.color, () => RepositoryLabelColor.make("ededed")),
            description: label.description,
          });
        }),
    };

    return Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const polling = yield* TestPolling;

      const cycle = yield* polling.poll(fixtureInstance);

      assert.deepStrictEqual(operations, ["catalog", "create:ready", "changes"]);
      assert.deepStrictEqual(cycle.preflightFindings, []);
    }).pipe(Effect.provide(pollingTestLayer(github, [], writer)));
  });

  it.effect(
    "reports a declared label that GitHub refuses to create as one need of the github plugin",
    () => {
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
        missingIssues: () => Effect.succeed([]),
        labels: () => Effect.succeed(emptyCatalog),
        changes: (_repository, cursor) =>
          Effect.succeed(RepositoryNotModified.make({ cursor, nextPollAt: Option.none() })),
        snapshot: () => Effect.die("an unchanged repository has no snapshots"),
      };
      const writer: GitHubLabelWriter["Service"] = {
        create: () =>
          Effect.fail(
            GitHubApiError.make({
              operation: "create-repository-label",
              status: Option.some(403),
              message: "GitHub returned HTTP status 403",
            }),
          ),
      };

      return Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const polling = yield* TestPolling;
        yield* polling.poll(fixtureInstance);
        yield* polling.poll(fixtureInstance);

        const current = yield* (yield* SourceFailures).current;
        assert.deepStrictEqual(
          current.map(({ plugin, failure }) => ({
            plugin,
            code: failure.code,
            key: failure.key,
            cause: Option.map(failure.cause, ({ _tag }): string => _tag),
          })),
          [
            {
              plugin: gitHubPluginName,
              code: labelNotCreatedCode,
              key: "label:basaltbytes/usine:ready",
              cause: Option.some("Refusal"),
            },
          ],
        );
        const needs = sourceFailureNeeds(current);
        assert.strictEqual(needs.length, 1);
        // The overview and the configuration read the core's findings from the same failure.
        assert.deepStrictEqual(
          labelPreflightFindings(current).map(({ repository, label, status }) => ({
            repository,
            label,
            status,
          })),
          [{ repository, label: GitHubLabelName.make("ready"), status: 403 }],
        );
      }).pipe(
        Effect.provide(
          pollingTestLayer(github, [], writer).pipe(Layer.provideMerge(sourceStateLayer)),
        ),
      );
    },
  );

  it.effect("creates each project's labels in its own repositories and none elsewhere", () => {
    const created: Array<string> = [];
    const github: GitHubPolling["Service"] = {
      itemLabels: () => Effect.die("unused item labels"),
      baseRefHead: unmovedBaseRefHead,
      checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
      missingIssues: () => Effect.succeed([]),
      labels: () => Effect.succeed(emptyCatalog),
      changes: (_repository, cursor) =>
        Effect.succeed(RepositoryNotModified.make({ cursor, nextPollAt: Option.none() })),
      snapshot: () => Effect.die("an unchanged repository has no snapshots"),
    };
    const writer: GitHubLabelWriter["Service"] = {
      create: (name, label) =>
        Effect.sync(() => {
          created.push(`${name}:${label.name}:${Option.getOrElse(label.color, () => "")}`);
          return RepositoryLabel.make({
            name: label.name,
            color: Option.getOrElse(label.color, () => RepositoryLabelColor.make("ededed")),
            description: label.description,
          });
        }),
    };

    return Effect.gen(function* () {
      const projects = yield* Schema.decodeEffect(UsineConfig)({
        version: 2,
        repos: [{ name: "acme/one" }, { name: "acme/two" }, { name: "acme/alone" }],
        projects: [
          {
            id: "alpha",
            name: "Alpha",
            repositories: ["acme/one"],
            labels: [{ name: "ready", color: "A2EEEF" }],
          },
          {
            id: "beta",
            name: "Beta",
            repositories: ["acme/two"],
            labels: [{ name: "ready", color: "D73A4A" }, { name: "triaged" }],
          },
        ],
      });
      const polling = yield* TestPolling;

      const cycle = yield* polling.poll(
        LoadedInstance.make({
          config: projects,
          agents: [agent],
          invalidAgents: [],
          loops: [],
          quarantinedLoops: [],
          warnings: [],
        }),
      );

      assert.deepStrictEqual(created.sort(), [
        "acme/one:ready:A2EEEF",
        "acme/two:ready:D73A4A",
        "acme/two:triaged:",
      ]);
      assert.deepStrictEqual(cycle.preflightFindings, []);
    }).pipe(Effect.provide(pollingTestLayer(github, [], writer)));
  });

  it.effect("defers provisioning when the first catalog request fails", () => {
    const operations: Array<string> = [];
    const github: GitHubPolling["Service"] = {
      itemLabels: () => Effect.die("unused item labels"),
      baseRefHead: unmovedBaseRefHead,
      checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
      missingIssues: () => Effect.succeed([]),
      labels: () =>
        Effect.fail(
          GitHubApiError.make({
            operation: "list-repository-labels",
            status: Option.some(502),
            message: "GitHub returned HTTP status 502",
          }),
        ),
      changes: (_repository, cursor) =>
        Effect.sync(() => {
          operations.push("changes");
          return RepositoryNotModified.make({ cursor, nextPollAt: Option.none() });
        }),
      snapshot: () => Effect.die("an unchanged repository has no snapshots"),
    };
    const writer: GitHubLabelWriter["Service"] = {
      create: (_repository, label) =>
        Effect.die(`no catalog was confirmed, so ${label.name} must not be created`),
    };

    return Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const polling = yield* TestPolling;

      const cycle = yield* polling.poll(fixtureInstance);

      assert.deepStrictEqual(operations, ["changes"]);
      assert.deepStrictEqual(cycle.preflightFindings, []);
      assert.deepStrictEqual(cycle.failures, []);
    }).pipe(Effect.provide(pollingTestLayer(github, [], writer)));
  });

  it.effect("preserves catalog failures and defers provisioning while rate-limited", () => {
    const retryAt = DateTime.makeUnsafe("2026-09-03T12:03:00Z");
    let rateLimited = false;
    const github: GitHubPolling["Service"] = {
      itemLabels: () => Effect.die("unused item labels"),
      baseRefHead: unmovedBaseRefHead,
      checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
      missingIssues: () => Effect.succeed([]),
      labels: () =>
        rateLimited
          ? Effect.fail(
              GitHubRateLimitError.make({
                operation: "list-repository-labels",
                retryAt,
                message: "catalog rate-limited",
              }),
            )
          : Effect.fail(
              GitHubApiError.make({
                operation: "list-repository-labels",
                status: Option.some(502),
                message: "catalog request failed",
              }),
            ),
      changes: (_repository, cursor) =>
        Effect.succeed(RepositoryNotModified.make({ cursor, nextPollAt: Option.none() })),
      snapshot: () => Effect.die("an unchanged repository has no snapshots"),
    };
    const writer: GitHubLabelWriter["Service"] = {
      create: (_repository, label) =>
        Effect.die(`the catalog is backing off, so ${label.name} must not be created`),
    };

    return Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const polling = yield* TestPolling;

      const decodedValue2 = yield* polling.poll(fixtureInstance);
      assert.deepStrictEqual(decodedValue2.failures, []);

      const decodedValue3 = yield* polling.poll(fixtureInstance);
      assert.deepStrictEqual(decodedValue3.failures, []);

      const sustained = yield* polling.poll(fixtureInstance);
      assert.lengthOf(sustained.failures, 1);
      assert.include(sustained.failures[0]?.message ?? "", "list-repository-labels");
      rateLimited = true;

      const cycle = yield* polling.poll(fixtureInstance);

      assert.deepStrictEqual(cycle.failures, sustained.failures);
      assert.deepStrictEqual(cycle.preflightFindings, []);
      assert(Option.isSome(cycle.nextPollAt));
      assert.strictEqual(
        DateTime.toEpochMillis(cycle.nextPollAt.value),
        DateTime.toEpochMillis(retryAt),
      );
    }).pipe(Effect.provide(pollingTestLayer(github, [], writer)));
  });

  it.effect("reconciles against the cursor's catalog when GitHub reports it unchanged", () => {
    const cursors = memoryCursorStore();
    const catalogRequests: Array<string> = [];
    const github: GitHubPolling["Service"] = {
      itemLabels: () => Effect.die("unused item labels"),
      baseRefHead: unmovedBaseRefHead,
      checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
      missingIssues: () => Effect.succeed([]),
      labels: (_repository, entityTag) =>
        Effect.sync(() => {
          catalogRequests.push(Option.getOrElse(entityTag, () => "none"));
          return catalogRequests.length === 1
            ? RepositoryLabelCatalog.make({
                entityTag: Option.some(catalogEntityTag),
                labels: [
                  RepositoryLabel.make({
                    name: RepositoryLabelName.make("ready"),
                    color: RepositoryLabelColor.make("a2eeef"),
                    description: Option.none(),
                  }),
                ],
              })
            : RepositoryLabelsNotModified.make();
        }),
      changes: (_repository, cursor) =>
        Effect.succeed(RepositoryNotModified.make({ cursor, nextPollAt: Option.none() })),
      snapshot: () => Effect.die("an unchanged repository has no snapshots"),
    };
    const writer: GitHubLabelWriter["Service"] = {
      create: (_repository, label) =>
        Effect.die(`${label.name} is already in the catalog, so it must not be created again`),
    };

    return Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const polling = yield* TestPolling;

      yield* polling.poll(fixtureInstance);
      const cycle = yield* polling.poll(fixtureInstance);

      assert.deepStrictEqual(catalogRequests, ["none", catalogEntityTag]);
      assert.deepStrictEqual(cycle.preflightFindings, []);
      assert.deepStrictEqual(cycle.failures, []);
      const entityTags = yield* storedCatalogEntityTags(cursors.stored);
      assert.deepStrictEqual(entityTags, [catalogEntityTag]);
    }).pipe(Effect.provide(pollingTestLayer(github, [], writer, undefined, cursors.store)));
  });

  it.effect(
    "refetches the catalog when GitHub reports it unchanged but the cursor holds no catalog",
    () => {
      const cursors = memoryCursorStore();
      const catalogRequests: Array<string> = [];
      const github: GitHubPolling["Service"] = {
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: unmovedBaseRefHead,
        checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
        missingIssues: () => Effect.succeed([]),
        labels: (_repository, entityTag) =>
          Effect.sync(() => {
            catalogRequests.push(Option.getOrElse(entityTag, () => "none"));
            return RepositoryLabelsNotModified.make();
          }),
        changes: (_repository, cursor) =>
          Effect.succeed(RepositoryNotModified.make({ cursor, nextPollAt: Option.none() })),
        snapshot: () => Effect.die("an unchanged repository has no snapshots"),
      };
      const writer: GitHubLabelWriter["Service"] = {
        create: (_repository, label) =>
          Effect.die(`${label.name} may exist, so it must not be created before a full read`),
      };

      return Effect.gen(function* () {
        const fixtureInstance = yield* instance;
        const polling = yield* TestPolling;
        yield* polling.poll(fixtureInstance);
        // The cursor as an earlier version wrote it: it kept the catalog's ETag, not its labels.
        for (const [key, value] of cursors.stored) {
          const { labels: _labels, ...earlier } = yield* Schema.decodeUnknownEffect(
            Schema.Record(Schema.String, Schema.Json),
          )(value);
          cursors.stored.set(key, { ...earlier, labelEntityTag: catalogEntityTag });
        }
        catalogRequests.length = 0;

        const cycle = yield* polling.poll(fixtureInstance);

        assert.deepStrictEqual(catalogRequests, [catalogEntityTag]);
        assert.deepStrictEqual(cycle.preflightFindings, []);
        assert.deepStrictEqual(cycle.failures, []);
        const entityTags = yield* storedCatalogEntityTags(cursors.stored);
        assert.deepStrictEqual(entityTags, [null]);

        yield* polling.poll(fixtureInstance);
        assert.deepStrictEqual(catalogRequests, [catalogEntityTag, "none"]);
      }).pipe(Effect.provide(pollingTestLayer(github, [], writer, undefined, cursors.store)));
    },
  );

  it.effect("continues change detection after a declaration cannot be created", () => {
    const operations: Array<string> = [];
    const github: GitHubPolling["Service"] = {
      itemLabels: () => Effect.die("unused item labels"),
      baseRefHead: unmovedBaseRefHead,
      checkOpenIssues: () => Effect.succeed({ missing: [], closed: [] }),
      missingIssues: () => Effect.succeed([]),
      labels: () => Effect.succeed(emptyCatalog),
      changes: (_repository, cursor) =>
        Effect.sync(() => {
          operations.push("changes");
          return RepositoryNotModified.make({ cursor, nextPollAt: Option.none() });
        }),
      snapshot: () => Effect.die("an unchanged repository has no snapshots"),
    };
    const writer: GitHubLabelWriter["Service"] = {
      create: () =>
        Effect.sync(() => operations.push("create")).pipe(
          Effect.flatMap(() =>
            Effect.fail(
              GitHubApiError.make({
                operation: "create-repository-label",
                status: Option.some(500),
                message: "GitHub returned HTTP status 500",
              }),
            ),
          ),
        ),
    };

    return Effect.gen(function* () {
      const fixtureInstance = yield* instance;
      const polling = yield* TestPolling;

      const cycle = yield* polling.poll(fixtureInstance);

      assert.deepStrictEqual(operations, ["create", "changes"]);
      assert.deepStrictEqual(
        cycle.preflightFindings.map(({ label }) => label),
        ["ready"],
      );
    }).pipe(Effect.provide(pollingTestLayer(github, [], writer)));
  });
});
