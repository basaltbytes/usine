import { PluginName, StreamName } from "@usine/plugin";
import { SecretId } from "@usine/plugin/host";
import {
  Environment,
  ObjectField,
  ObjectType,
  TypeReference,
  Variable,
  type StreamDescriptor,
} from "@usine/plugin/stream";
import { Effect, Schema } from "effect";

export const sentry = PluginName.make("sentry");
export const stream = StreamName.make("sentry.issue");
export const token = SecretId.make("token");
export const clientSecret = SecretId.make("client_secret");
export const Slug = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]+$/u));
export const Settings = Schema.Struct({
  organization: Slug,
  projects: Schema.NonEmptyArray(Slug),
  pollMinutes: Schema.Int.check(Schema.isGreaterThan(0))
    .annotate({ default: 5 })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(5))),
  // The JSON Schema leaves out an annotation that follows a custom filter.
  baseUrl: Schema.String.annotate({ default: "https://sentry.io" })
    .check(
      Schema.makeFilter((value) => {
        const url = URL.parse(value);
        return (
          url !== null &&
          ["https:", "http:"].includes(url.protocol) &&
          url.username === "" &&
          url.password === "" &&
          url.search === "" &&
          url.hash === ""
        );
      }),
    )
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed("https://sentry.io"))),
}).pipe(Schema.encodeKeys({ pollMinutes: "poll_minutes", baseUrl: "base_url" }));
export type Settings = typeof Settings.Type;
export const IssueId = Schema.String.check(Schema.isPattern(/^\d+$/u));
const Project = Schema.Struct({
  id: Schema.String,
  slug: Slug,
  name: Schema.String,
  platform: Schema.NullOr(Schema.String),
});
const timestamp = Schema.String.check(
  Schema.makeFilter((value) => Number.isFinite(Date.parse(value))),
);
const optionalText = Schema.NullOr(Schema.String).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed(null)),
);
export const Issue = Schema.Struct({
  id: IssueId,
  shortId: Schema.String,
  title: Schema.String,
  culprit: optionalText,
  level: Schema.String,
  status: Schema.Literals(["unresolved", "resolved", "ignored", "resolvedInNextRelease", "muted"]),
  substatus: Schema.NullOr(
    Schema.Literals([
      "new",
      "ongoing",
      "regressed",
      "escalating",
      "archived_until_escalating",
      "archived_until_condition_met",
      "archived_forever",
    ]),
  ),
  priority: optionalText,
  issueType: optionalText,
  project: Project,
  permalink: Schema.String.check(Schema.makeFilter((value) => URL.canParse(value))),
  firstSeen: timestamp,
  lastSeen: timestamp,
  count: Schema.Union([Schema.FiniteFromString, Schema.Int]),
  userCount: Schema.Int,
});
export type Issue = typeof Issue.Type;
export const payloadOf = ({ permalink, ...issue }: Issue, episode: number) => ({
  ...issue,
  url: permalink,
  episode,
});
const object = (name: string, keys: string[]) =>
  ObjectType.make({
    name,
    fields: keys.map((field) =>
      ObjectField.make({
        name: field,
        type: TypeReference.make(
          field === "project"
            ? "SentryProject"
            : ["episode", "userCount", "count"].includes(field)
              ? "int"
              : "string",
        ),
        nullable: ["platform", "priority", "issueType", "substatus", "culprit"].includes(field),
      }),
    ),
  });
export const descriptor: StreamDescriptor = {
  name: stream,
  label: "Sentry issue",
  settings: Schema.Struct({}),
  settingFields: [],
  environment: Environment.make({
    types: [
      object("SentryProject", Object.keys(Project.fields)),
      object("SentryIssue", [
        ...Object.keys(Issue.fields).filter((k) => k !== "permalink"),
        "episode",
        "url",
      ]),
    ],
    variables: [Variable.make({ name: "item", type: TypeReference.make("SentryIssue") })],
  }),
  condition: "required",
  repository: "none",
  subject: "item",
  labels: false,
  pullRequest: false,
  backfill: false,
  loopKeys: ["ci"],
};
