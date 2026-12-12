import { PluginHttp, PluginSecrets, PluginSettings } from "@usine/plugin/host";
import { type Brand, Context, Layer, Effect, Option, Schedule, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import { Issue, type Settings, token } from "./model.ts";

export class SentryError extends Schema.TaggedError<SentryError, Brand.Brand<"SentryError">>()(
  "SentryError",
  { status: Schema.Int },
) {
  override get message() {
    return this.status === 0
      ? "Sentry did not return a valid response."
      : `Sentry returned HTTP ${this.status}.`;
  }
}
class InvalidIssue extends Schema.TaggedError<InvalidIssue, Brand.Brand<"InvalidIssue">>()(
  "InvalidIssue",
  { id: Schema.String },
) {
  override get message() {
    return "Sentry returned an unsupported issue.";
  }
}
class RateLimited extends Schema.TaggedError<RateLimited, Brand.Brand<"RateLimited">>()(
  "RateLimited",
  { reset: Schema.Finite },
) {}
const retries = Schedule.recurs(3).pipe(
  Schedule.modifyDelay<number, RateLimited | SentryError>(({ input, now, attempt }) => {
    const delay = input._tag === "RateLimited" && input.reset > now ? input.reset - now : 60000;
    return Effect.logInfo("Retrying a rate-limited Sentry request", { attempt, delay }).pipe(
      Effect.as(delay),
    );
  }),
);
const decodeIssue = Schema.decodeUnknownOption(Issue);
const unavailable = () => SentryError.make({ status: 0 });
const nextCursor = (link: string | undefined) => {
  const next = link
    ?.split(",")
    .find((part) => part.includes('rel="next"') && part.includes('results="true"'));
  return next?.match(/cursor="([^"]+)"/u)?.[1];
};
const makeClient = Effect.gen(function* () {
  const settings = yield* PluginSettings<Settings>();
  const http = yield* PluginHttp;
  const secrets = yield* PluginSecrets;
  const root = `${settings.baseUrl.replace(/\/$/u, "")}/api/0/organizations/${settings.organization}/issues/`;
  const request = Effect.fn("Sentry.request")(function* (
    path: string,
    retry: boolean,
    body?: Schema.JsonObject,
  ) {
    yield* Effect.annotateCurrentSpan({ organization: settings.organization, path });
    const url = root + path;
    const req =
      body === undefined
        ? HttpClientRequest.get(url)
        : HttpClientRequest.put(url).pipe(HttpClientRequest.bodyJsonUnsafe(body));
    const send = Effect.gen(function* () {
      const secret = yield* secrets.get(token).pipe(Effect.mapError(unavailable));
      if (Option.isNone(secret)) return yield* SentryError.make({ status: 401 });
      const response = yield* http
        .execute(HttpClientRequest.bearerToken(req, secret.value))
        .pipe(Effect.timeout("15 seconds"), Effect.mapError(unavailable));
      const { status, headers } = response;
      if (status === 429 && retry) {
        const reset = Number(headers["x-sentry-rate-limit-reset"]) * 1000;
        return yield* RateLimited.make({ reset: Number.isFinite(reset) ? reset : 0 });
      }
      if (status < 200 || status >= 300) return yield* SentryError.make({ status });
      return response;
    });
    return yield* send.pipe(
      Effect.retry({ while: (error) => error._tag === "RateLimited", schedule: retries }),
      Effect.catchTag("RateLimited", () => Effect.fail(SentryError.make({ status: 429 }))),
    );
  });
  const read = Effect.fn("Sentry.read")(function* (id: string, retry = false) {
    const response = yield* request(id + "/", retry);
    const issue = yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Issue)),
      Effect.mapError(() => InvalidIssue.make({ id })),
    );
    if (issue.id !== id || !settings.projects.includes(issue.project.slug))
      return yield* SentryError.make({ status: 404 });
    return issue;
  });
  const page = Effect.fn("Sentry.page")(function* (cursor?: string) {
    const params = new URLSearchParams({ query: "is:unresolved", sort: "date", limit: "100" });
    for (const project of settings.projects) params.append("project", project);
    if (cursor !== undefined) params.set("cursor", cursor);
    const response = yield* request("?" + params.toString(), true);
    const entries = yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Unknown))),
      Effect.mapError(unavailable),
    );
    const issues: Issue[] = [];
    for (const [index, entry] of entries.entries()) {
      const issue = decodeIssue(entry);
      if (Option.isNone(issue)) {
        yield* Effect.logWarning("Skipping an unsupported Sentry issue", {
          organization: settings.organization,
          index,
        });
        continue;
      }
      if (settings.projects.includes(issue.value.project.slug)) issues.push(issue.value);
    }
    return {
      issues,
      next: nextCursor(response.headers.link),
    };
  });
  const probe = (project?: string) =>
    request(project === undefined ? "?limit=1" : "?limit=1&project=" + project, false).pipe(
      Effect.asVoid,
    );
  return { settings, read, page, probe, request };
});
export type Client = Effect.Success<typeof makeClient>;
export class SentryClient extends Context.Service<SentryClient, Client>()(
  "@usine/plugin-sentry/client/SentryClient",
) {
  static readonly layer = Layer.effect(SentryClient, makeClient);
}
