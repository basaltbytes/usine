import { InstanceDirectory } from "@usine/core/instance";
import { readAdminToken } from "../auth/local.ts";
import { RunId } from "@usine/core/run";
import { AccessProblem } from "@usine/github/diagnosis";
import { type Brand, type DateTime, Effect, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { type Port, SERVER_HOST } from "../cli.ts";

const OPERATOR_API_TIMEOUT = "5 seconds";

// The CLI decodes only the fields that it reads, so that it reads an instance of another engine
// version.

/** A Run as `GET /api/views/navigation` lists it. */
export class ListedRun extends Schema.Class<
  ListedRun,
  Brand.Brand<"@usine/server/instance/operator-api/ListedRun">
>("@usine/server/ListedRun")({
  id: RunId,
  state: Schema.String,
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

// Each entry of the answer is `{ problem, notice }`; the CLI writes the problem's text itself.
const decodeEntry = Schema.decodeUnknownOption(Schema.Struct({ problem: AccessProblem }));

/** The latest GitHub access check of a running instance. */
export interface ListedGitHubAccess {
  /** When the check ended, or `None` before the first check ends and without a GitHub App. */
  readonly checkedAt: Option.Option<DateTime.Utc>;
  readonly problems: ReadonlyArray<AccessProblem>;
  /** The number of problems that this usine version can't decode. */
  readonly undecoded: number;
}

const decodeFailure = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }));

const Configuration = Schema.Struct({
  workers: Schema.Array(
    Schema.Struct({
      gateway: Schema.NullOr(Schema.Struct({ adminTokenEnv: Schema.NonEmptyString })),
    }),
  ),
});

/** The running instance's operator API didn't answer, or its answer didn't decode. */
export class OperatorApiError extends Schema.TaggedError<
  OperatorApiError,
  Brand.Brand<"@usine/server/instance/operator-api/OperatorApiError">
>("@usine/server/OperatorApiError")("OperatorApiError", {
  url: Schema.String,
  reason: Schema.String,
  /** The HTTP status of the answer; absent when the server didn't answer. */
  status: Schema.optionalKey(Schema.Int),
}) {}

const apiUrl = (port: Port, path: string) => `http://${SERVER_HOST}:${port}${path}`;

const getJson = <A, I>(
  port: Port,
  path: string,
  schema: Schema.Codec<A, I>,
  directory: InstanceDirectory,
  headers: Readonly<Record<string, string>> = {},
) => {
  const url = apiUrl(port, path);
  const read = Effect.gen(function* () {
    const token = yield* readAdminToken(directory);
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.get(url, {
      headers: { ...headers, authorization: `Bearer ${Redacted.value(token)}` },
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
        onSome: ({ message }) => message,
      }),
    });
  });
  const unanswered = (error: { readonly message: string }) =>
    Effect.fail(OperatorApiError.make({ url, reason: error.message }));
  return read.pipe(
    Effect.timeout(OPERATOR_API_TIMEOUT),
    Effect.catchTags({
      HttpClientError: unanswered,
      SchemaError: unanswered,
      TimeoutError: unanswered,
    }),
  );
};

/**
 * Reads `path` of the instance that listens on `port`. An instance older than the `views` group
 * answers it with HTTP 404; then reads `legacyPath` with the view named in the `X-Usine-View`
 * header, as that instance serves it.
 */
const getView = <A, I>(
  port: Port,
  path: string,
  schema: Schema.Codec<A, I>,
  directory: InstanceDirectory,
  legacy: { readonly path: string; readonly view: string },
) =>
  getJson(port, path, schema, directory).pipe(
    Effect.catchIf(
      (error) => error.status === 404,
      () =>
        Effect.logInfo("The instance has no views group; reading the view by its header", {
          path,
          legacyPath: legacy.path,
          view: legacy.view,
        }).pipe(
          Effect.andThen(
            getJson(port, legacy.path, schema, directory, { "x-usine-view": legacy.view }),
          ),
        ),
    ),
  );

/**
 * Lists the Runs of the instance that listens on `port`, with one `GET /api/views/navigation`,
 * which has the projects' runs without their boards.
 */
export const listRuns = Effect.fn("Instance.listRuns")(function* (
  port: Port,
  directory: InstanceDirectory = InstanceDirectory.make(process.cwd()),
) {
  const navigation = yield* getView(port, "/api/views/navigation", Navigation, directory, {
    path: "/api/overview",
    view: "shell",
  });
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
    Option.map(decodeEntry(entry), ({ problem }) => problem),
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
 * Returns the environment variables with the gateways' admin tokens, which `usine up` reads at
 * startup, from `GET /api/views/configuration`.
 */
export const gatewayTokenVariables = Effect.fn("Instance.gatewayTokenVariables")(function* (
  port: Port,
  directory: InstanceDirectory = InstanceDirectory.make(process.cwd()),
) {
  const configuration = yield* getView(port, "/api/views/configuration", Configuration, directory, {
    path: "/api/configuration",
    view: "full",
  });
  return [...new Set(configuration.workers.flatMap(({ gateway }) => gateway?.adminTokenEnv ?? []))];
});

/**
 * Returns whether the `usine up` on `port` has started: `GET /api/version` returns HTTP 200. Until
 * then, its listener answers every request with HTTP 503.
 */
export const hasStarted = (port: Port) =>
  Effect.flatMap(HttpClient.HttpClient, (client) => client.get(apiUrl(port, "/api/version"))).pipe(
    Effect.flatMap((response) => Effect.as(response.text, response.status === 200)),
    Effect.timeout("2 seconds"),
    Effect.orElseSucceed(() => false),
  );

/** Whether the Run has a live Attempt. */
export const hasLiveAttempt = (run: ListedRun): boolean => run.state === "Running";
