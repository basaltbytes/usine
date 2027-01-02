import { DEFAULT_HOST, type Host, localUrl } from "../deployment.ts";
import { PluginLoadView } from "@usine/api/configuration";
import { InstanceDirectory } from "@usine/core/instance";
import { PluginName } from "@usine/core/plugin";
import { readAdminToken } from "../auth/local.ts";
import { RunId } from "@usine/core/run";
import { plainText } from "@usine/core/message";
import { ReleaseVersion } from "@usine/core/upgrade";
import { type Brand, type DateTime, Effect, Option, Redacted, Schema, SchemaGetter } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { readRecord, instanceFiles } from "./record.ts";
import { type Port } from "../cli.ts";

const OPERATOR_API_TIMEOUT = "5 seconds";

// The CLI decodes only the fields that it reads, so that it reads an instance of another engine
// version, as across an upgrade. For the same reason, it sends no `X-Usine-Api-Version` header,
// which an instance of another release would refuse.

/**
 * The tag of a Run's state, such as `Running`: the `_tag` of the state that a view answers, or the
 * state itself from an instance whose views answered only the tag. A state that this CLI doesn't
 * know keeps its tag.
 */
const ListedRunState = Schema.Union([
  Schema.String,
  Schema.Struct({ _tag: Schema.String }).pipe(
    Schema.decodeTo(Schema.String, {
      decode: SchemaGetter.transform(({ _tag }) => _tag),
      encode: SchemaGetter.transform((_tag) => ({ _tag })),
    }),
  ),
]);

/** A Run as `GET /api/views/navigation` lists it. */
export class ListedRun extends Schema.Class<
  ListedRun,
  Brand.Brand<"@usine/server/instance/operator-api/ListedRun">
>("@usine/server/ListedRun")({
  id: RunId,
  state: ListedRunState,
}) {}

const Navigation = Schema.Struct({
  projects: Schema.Array(Schema.Struct({ runs: Schema.Array(ListedRun) })),
});

/** How the instance acts on GitHub, as `GET /api/github` describes it. */
const ListedGitHubIdentity = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("app"), login: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("personal"),
    login: Schema.String,
    source: Schema.Literals(["gh", "environment"]),
  }),
]);
export type ListedGitHubIdentity = typeof ListedGitHubIdentity.Type;

/**
 * The latest GitHub access check, as `GET /api/github/access` returns it. Each problem decodes on
 * its own, so that a problem of another engine version doesn't fail the whole answer.
 */
const GitHubAccessAnswer = Schema.Struct({
  checkedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  problems: Schema.Array(Schema.Unknown),
});

/** A GitHub access problem, as the notice that the instance wrote for it. */
interface ListedAccessProblem {
  readonly title: string;
  /** The sentence, as plain text. */
  readonly message: string;
  /** The buttons of the notice that open an address: the fix of the problem. */
  readonly links: ReadonlyArray<{ readonly label: string; readonly url: string }>;
}

// Each entry of the answer is `{ problem, notice }`; the CLI writes the notice that the instance
// built from its message catalog, and skips the buttons that don't open an address.
const decodeEntry = Schema.decodeUnknownOption(
  Schema.Struct({
    notice: Schema.Struct({
      title: Schema.String,
      message: Schema.String,
      actions: Schema.Array(Schema.Unknown),
    }),
  }),
);
const decodeLink = Schema.decodeUnknownOption(
  Schema.TaggedStruct("Open", { label: Schema.String, url: Schema.String }),
);

/** The latest GitHub access check of a running instance. */
export interface ListedGitHubAccess {
  /** When the check ended, or `None` before the first check ends and without a GitHub App. */
  readonly checkedAt: Option.Option<DateTime.Utc>;
  readonly problems: ReadonlyArray<ListedAccessProblem>;
  /** The number of problems that this usine version can't decode. */
  readonly undecoded: number;
}

// An error of the operator API is `{ code, data, message }`; an older server answered
// `{ error, message }`.
const decodeFailure = Schema.decodeUnknownOption(
  Schema.Struct({ code: Schema.optional(Schema.String), message: Schema.String }),
);

const Configuration = Schema.Struct({
  workers: Schema.Array(
    Schema.Struct({
      gateway: Schema.NullOr(Schema.Struct({ adminTokenEnv: Schema.NonEmptyString })),
    }),
  ),
});

/** The plugins of the instance, as `GET /api/configuration/plugins` lists them. */
const Plugins = Schema.Struct({
  plugins: Schema.Array(Schema.Struct({ name: PluginName, load: PluginLoadView })),
});

/** The running instance's operator API didn't answer, or its answer didn't decode. */
export class OperatorApiError extends Schema.TaggedError<
  OperatorApiError,
  Brand.Brand<"@usine/server/instance/operator-api/OperatorApiError">
>("@usine/server/OperatorApiError")("OperatorApiError", {
  url: Schema.String,
  reason: Schema.String,
  /** The HTTP status of a refusal, absent when nothing answered or the answer didn't decode. */
  status: Schema.optional(Schema.Int),
}) {}

/**
 * The running instance answered HTTP 404 for a view: it runs a release older than this CLI's, from
 * before the views of `/api/views`. This CLI has no other read of the same data.
 */
export class OlderInstanceError extends Schema.TaggedError<
  OlderInstanceError,
  Brand.Brand<"@usine/server/instance/operator-api/OlderInstanceError">
>("@usine/server/OlderInstanceError")("OlderInstanceError", {
  url: Schema.String,
}) {}

const getJson = <A, I>(
  port: Port,
  path: string,
  schema: Schema.Codec<A, I>,
  directory: InstanceDirectory,
) =>
  Effect.gen(function* () {
    const record = yield* readRecord(instanceFiles(directory)).pipe(
      Effect.orElseSucceed(() => Option.none()),
    );
    const host = Option.match(record, {
      onSome: (r) => (r.launch.port === port ? r.launch.host : DEFAULT_HOST),
      onNone: () => DEFAULT_HOST,
    });
    const url = localUrl({ port, host }) + path;
    const read = Effect.gen(function* () {
      const token = yield* readAdminToken(directory);
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(url, {
        headers: { authorization: `Bearer ${Redacted.value(token)}` },
      });
      if (response.status >= 200 && response.status < 300)
        return yield* HttpClientResponse.schemaBodyJson(schema)(response);
      // The operator API explains a refusal in the `message` of its error body.
      const body = yield* Effect.orElseSucceed(response.json, () => null);
      return yield* OperatorApiError.make({
        url,
        status: response.status,
        reason: Option.match(decodeFailure(body), {
          onNone: () => `HTTP status ${response.status}`,
          onSome: ({ code, message }) =>
            code === undefined ? message : `${plainText(message)} (${code})`,
        }),
      });
    });
    const unanswered = (error: { readonly message: string }) =>
      Effect.fail(OperatorApiError.make({ url, reason: error.message }));
    return yield* read.pipe(
      Effect.timeout(OPERATOR_API_TIMEOUT),
      Effect.catchTags({
        HttpClientError: unanswered,
        SchemaError: unanswered,
        TimeoutError: unanswered,
      }),
    );
  });

/** Reads a view, and fails with `OlderInstanceError` if the instance doesn't serve it. */
const getView = <A, I>(
  port: Port,
  path: string,
  schema: Schema.Codec<A, I>,
  directory: InstanceDirectory,
) =>
  getJson(port, path, schema, directory).pipe(
    Effect.catchTag("OperatorApiError", (error) =>
      Effect.fail<OperatorApiError | OlderInstanceError>(
        error.status === 404 ? OlderInstanceError.make({ url: error.url }) : error,
      ),
    ),
  );

/**
 * Lists the Runs of the instance that listens on `port`, with one `GET /api/views/navigation`,
 * which has the projects' runs without their boards. Fails with `OlderInstanceError` on an
 * instance of an older release, which has no such view.
 */
export const listRuns = Effect.fn("Instance.listRuns")(function* (
  port: Port,
  directory: InstanceDirectory = InstanceDirectory.make(process.cwd()),
) {
  const navigation = yield* getView(port, "/api/views/navigation", Navigation, directory);
  return navigation.projects.flatMap(({ runs }) => runs);
});

/**
 * Reads how the instance that listens on `port` acts on GitHub, with one `GET /api/github`. The
 * answer never carries a token.
 */
export const readGitHubIdentity = Effect.fn("Instance.readGitHubIdentity")(function* (
  port: Port,
  directory: InstanceDirectory = InstanceDirectory.make(process.cwd()),
) {
  return yield* getJson(port, "/api/github", ListedGitHubIdentity, directory);
});

/**
 * Reads the latest GitHub access check of the instance that listens on `port`, with one
 * `GET /api/github/access`, which needs the instance admin role.
 */
export const readGitHubAccess = Effect.fn("Instance.readGitHubAccess")(function* (
  port: Port,
  directory: InstanceDirectory = InstanceDirectory.make(process.cwd()),
) {
  const answer = yield* getJson(port, "/api/github/access", GitHubAccessAnswer, directory);
  const decoded = answer.problems.map((entry) =>
    Option.map(decodeEntry(entry), ({ notice }) => ({
      title: notice.title,
      message: plainText(notice.message),
      links: notice.actions.flatMap((action) =>
        Option.toArray(Option.map(decodeLink(action), ({ label, url }) => ({ label, url }))),
      ),
    })),
  );
  const problems = decoded.flatMap(Option.toArray);
  const access: ListedGitHubAccess = {
    checkedAt: Option.fromNullOr(answer.checkedAt),
    problems,
    undecoded: decoded.length - problems.length,
  };
  return access;
});

/**
 * Returns the names of the plugins that the instance that listens on `port` didn't load, with one
 * `GET /api/configuration/plugins`, which needs the instance admin role. Fails with
 * `OlderInstanceError` on an instance of an older release, which doesn't list its plugins.
 */
export const readUnloadedPlugins = Effect.fn("Instance.readUnloadedPlugins")(function* (
  port: Port,
  directory: InstanceDirectory = InstanceDirectory.make(process.cwd()),
) {
  const { plugins } = yield* getView(port, "/api/configuration/plugins", Plugins, directory);
  return plugins.flatMap(({ name, load }) => (load === "Loaded" ? [] : [name]));
});

/**
 * Returns the environment variables with the gateways' admin tokens, which `usine up` reads at
 * startup, from `GET /api/views/configuration`. Fails with `OlderInstanceError` on an instance of an
 * older release, which has no such view.
 */
export const gatewayTokenVariables = Effect.fn("Instance.gatewayTokenVariables")(function* (
  port: Port,
  directory: InstanceDirectory = InstanceDirectory.make(process.cwd()),
) {
  const configuration = yield* getView(port, "/api/views/configuration", Configuration, directory);
  return [...new Set(configuration.workers.flatMap(({ gateway }) => gateway?.adminTokenEnv ?? []))];
});

const decodeVersion = Schema.decodeUnknownOption(Schema.fromJsonString(ReleaseVersion));

/** What a started `usine up` answers to `GET /api/version`. */
export interface StartAnswer {
  /** The `@usine/server` version of the process, or `None` if the body isn't a release version. */
  readonly version: Option.Option<ReleaseVersion>;
}

/**
 * Returns the answer of the `usine up` on `port` once it has started: `GET /api/version` returns
 * HTTP 200. Until then, its listener answers every request with HTTP 503, and this returns `None`.
 */
export const readStartAnswer = (launch: { port: Port; host: Host }) =>
  Effect.flatMap(HttpClient.HttpClient, (client) =>
    client.get(localUrl(launch) + "/api/version"),
  ).pipe(
    Effect.flatMap((response) =>
      Effect.map(response.text, (body) =>
        response.status === 200
          ? Option.some<StartAnswer>({ version: decodeVersion(body) })
          : Option.none<StartAnswer>(),
      ),
    ),
    Effect.timeout("2 seconds"),
    Effect.orElseSucceed(() => Option.none<StartAnswer>()),
  );

/** Whether the Run has a live Attempt. */
export const hasLiveAttempt = (run: ListedRun): boolean => run.state === "Running";
