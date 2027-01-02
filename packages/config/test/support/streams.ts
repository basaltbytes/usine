import {
  Environment,
  ObjectField,
  ObjectType,
  TypeReference,
  Variable,
} from "@usine/core/expression";
import { PluginName, StreamName } from "@usine/core/plugin";
import { SecretId } from "@usine/plugin/host";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { Context, Effect, Layer, Schema } from "effect";
import { ConfigParser } from "../../src/parser.ts";
import { type KnownPlugin, type KnownPlugins, PluginCatalog } from "../../src/plugin/plugin.ts";
import { EffectRegistry } from "../../src/effect.ts";
import { StreamCatalog } from "../../src/stream/catalog.ts";

/**
 * Stream descriptors for the config package's tests, with the flags of the GitHub and schedule
 * streams and environments that hold only the fields these tests read. The bundled descriptors
 * are in `@usine/orchestrator`, which this package can't import.
 */

type FieldDeclaration = readonly [name: string, type: string, nullability?: "nullable"];

const objectType = (name: string, fields: ReadonlyArray<FieldDeclaration>): ObjectType =>
  ObjectType.make({
    name,
    fields: fields.map(([field, type, nullability]) =>
      ObjectField.make({
        name: field,
        type: TypeReference.make(type),
        nullable: nullability === "nullable",
      }),
    ),
  });

const itemEnvironment = (types: ReadonlyArray<ObjectType>, item: string) =>
  Environment.make({
    types,
    variables: [Variable.make({ name: "item", type: TypeReference.make(item) })],
  });

const actor = objectType("Actor", [["login", "string"]]);
const label = objectType("Label", [["name", "string"]]);
const labels = objectType("Labels", [
  ["totalCount", "int"],
  ["nodes", "list<Label>"],
]);

const issueStream: StreamDescriptor = {
  name: StreamName.make("github.issue"),
  label: "issue",
  settings: Schema.Struct({}),
  settingFields: [],
  environment: itemEnvironment(
    [
      label,
      labels,
      objectType("PullRequestReference", [["state", "string"]]),
      objectType("PullRequestReferences", [["nodes", "list<PullRequestReference>"]]),
      objectType("IssuePayload", [
        ["number", "int"],
        ["title", "string"],
        ["state", "string"],
        ["labels", "Labels"],
        ["closedByPullRequestsReferences", "PullRequestReferences"],
      ]),
    ],
    "IssuePayload",
  ),
  condition: "unless-labels",
  repository: "source",
  subject: "item",
  labels: true,
  pullRequest: false,
  backfill: true,
  loopKeys: ["labels", "ci"],
};

const pullRequestStream: StreamDescriptor = {
  ...issueStream,
  name: StreamName.make("github.pr"),
  label: "pull request",
  environment: itemEnvironment(
    [
      actor,
      label,
      labels,
      objectType("Commit", [["oid", "string"]]),
      objectType("Review", [
        ["author", "Actor", "nullable"],
        ["commit", "Commit", "nullable"],
      ]),
      objectType("Reviews", [["nodes", "list<Review>"]]),
      objectType("ReviewThread", [["isResolved", "bool"]]),
      objectType("ReviewThreads", [["nodes", "list<ReviewThread>"]]),
      objectType("PullRequestPayload", [
        ["number", "int"],
        ["title", "string"],
        ["state", "string"],
        ["isDraft", "bool"],
        ["headRefOid", "string"],
        ["additions", "int"],
        ["reviewDecision", "string", "nullable"],
        ["labels", "Labels"],
        ["reviews", "Reviews"],
        ["reviewThreads", "ReviewThreads"],
      ]),
    ],
    "PullRequestPayload",
  ),
  pullRequest: true,
  loopKeys: ["labels", "ci", "check"],
};

const ScheduleSettings = Schema.Struct({
  cron: Schema.NonEmptyString,
  tz: Schema.NonEmptyString.pipe(Schema.withDecodingDefaultKey(Effect.succeed("UTC"))),
});

const scheduleStream: StreamDescriptor<typeof ScheduleSettings.Type> = {
  name: StreamName.make("schedule"),
  label: "schedule",
  settings: ScheduleSettings,
  settingFields: [
    { key: "cron", label: "Cron", default: "0 9 * * 1" },
    { key: "tz", label: "Time zone", default: "UTC" },
  ],
  environment: itemEnvironment(
    [
      objectType("Tick", [
        ["scheduledAt", "string"],
        ["tz", "string"],
      ]),
      objectType("SchedulePayload", [["tick", "Tick"]]),
    ],
    "SchedulePayload",
  ),
  condition: "required",
  repository: "source",
  subject: "none",
  labels: false,
  pullRequest: false,
  backfill: false,
  loopKeys: ["ci"],
};

/** The test streams: `github.issue`, `github.pr` and `schedule`. */
export const testStreams: ReadonlyArray<StreamDescriptor> = [
  issueStream,
  pullRequestStream,
  scheduleStream,
];

/** Provides the catalog of the test streams. */
export const testStreamsLayer = StreamCatalog.make(testStreams).pipe(
  Layer.orDie,
  Layer.merge(Layer.succeed(EffectRegistry, { specs: [] })),
);

/** A catalog of the test streams, for a parser built without a layer. */
export const testStreamCatalog: StreamCatalog["Service"] = Effect.runSync(
  testStreamsLayer.pipe(
    Layer.build,
    Effect.scoped,
    Effect.map((services) => Context.get(services, StreamCatalog)),
  ),
);

/** The GitHub plugin's manifest as validation reads it, with its settings and secret. */
export const testGitHubPlugin: KnownPlugin = {
  name: PluginName.make("github"),
  bundled: true,
  settings: Schema.Struct({
    poll_interval: Schema.optionalKey(Schema.Int),
    webhooks: Schema.optionalKey(
      Schema.Struct({
        mode: Schema.Literals(["off", "deliveries", "endpoint"]),
        public_url: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
  secrets: [
    { id: SecretId.make("webhook_secret"), description: "Signs deliveries", required: false },
  ],
};

/** The plugins that ship with the server, as validation reads them. */
export const testPlugins: KnownPlugins = {
  plugins: [
    testGitHubPlugin,
    { name: PluginName.make("schedule"), bundled: true, settings: Schema.Struct({}), secrets: [] },
  ],
  bundled: [PluginName.make("github"), PluginName.make("schedule")],
  loaded: [PluginName.make("github"), PluginName.make("schedule")],
};

/** Provides a parser on the CEL engine, the test streams, and the bundled plugins. */
export const testParserLayer = ConfigParser.layer.pipe(
  Layer.provide(Layer.mergeAll(MarcbachmannCelLayer, testStreamsLayer)),
  Layer.provide(Layer.succeed(PluginCatalog, testPlugins)),
);
