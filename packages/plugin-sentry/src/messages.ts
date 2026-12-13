import { SourceFailureReport } from "@usine/plugin/host";
import { MessageCode, MessageTemplate, type MessageDeclaration } from "@usine/plugin/message";
import { OperationName } from "@usine/plugin/operation";
import { Effect, Option, Schema } from "effect";
import { SentryClient, type Client, type SentryError } from "./client.ts";
import type { Settings } from "./model.ts";

const message = (
  name: string,
  title: string,
  text: string,
  data: Schema.Codec<unknown, Schema.JsonObject> = Schema.Struct({}),
): MessageDeclaration => ({
  code: MessageCode.make("sentry." + name),
  title: Option.some(MessageTemplate.make(title)),
  template: MessageTemplate.make(text),
  data,
});
const projectUnreadable = message(
  "project_unreadable",
  "Can't read {project}",
  "Sentry doesn't show the project {project} of {organization} to this token: the project doesn't exist, or the token can't read it.",
  Schema.Struct({ organization: Schema.String, project: Schema.String }),
);
const refused = message(
  "token_refused",
  "Sentry refused the token",
  "Check that the token can read issues in this organization.",
);
const unreachable = message(
  "unreachable",
  "Can't reach Sentry",
  "Check the Sentry URL and the server's connection to Sentry.",
);
export const recheck = OperationName.make("sentry.recheck");
export const label = message("recheck", "Check again now", "Check again now");
export const passed = message(
  "recheck_passed",
  "Sentry accepted the token",
  "Sentry accepted the token.",
);
export const failed = message(
  "recheck_failed",
  "Sentry check failed",
  "Sentry check failed with status {status}.",
  Schema.Struct({ status: Schema.Int }),
);
export const messages = [projectUnreadable, refused, unreachable, label, passed, failed];

const operation = { _tag: "Operation", operation: recheck, parameters: {} } as const;
const common = {
  severity: "error",
  repository: Option.none(),
  loop: Option.none(),
  cause: Option.none(),
} as const;
export const failure = (settings: Settings, { status }: SentryError) => {
  const auth = status === 401 || status === 403;
  return SourceFailureReport.make({
    ...common,
    key: auth ? "token" : "api",
    code: auth ? refused.code : unreachable.code,
    data: {},
    repairs: auth
      ? [
          {
            _tag: "Open",
            url: new URL("/settings/account/api/auth-tokens/", settings.baseUrl),
            label: "Open Sentry tokens",
          },
          operation,
        ]
      : [operation],
  });
};
const projects = Effect.fn("Sentry.checkProjects")(function* (client: Client) {
  const { organization, projects } = client.settings;
  return yield* Effect.forEach(
    projects,
    (project, index) =>
      client.probe(project).pipe(
        Effect.match({
          onSuccess: () => [],
          onFailure: ({ status }) =>
            status >= 400 && status < 500 && status !== 401 && status !== 429
              ? [
                  {
                    path: ["projects", index],
                    code: projectUnreadable.code,
                    data: { project, organization },
                  },
                ]
              : [],
        }),
      ),
    { concurrency: 4 },
  ).pipe(Effect.map((results) => results.flat()));
});
export const checkSettings = SentryClient.pipe(
  // A candidate settings check runs before the plugin layer exists.
  // @effect-diagnostics-next-line strictEffectProvide:off
  Effect.provide(SentryClient.layer),
  Effect.flatMap(projects),
  Effect.timeoutOption("8 seconds"),
  Effect.map(Option.getOrElse(() => [])),
);
export const projectFailures = (client: Client) =>
  projects(client).pipe(
    Effect.map((problems) =>
      problems.map(({ code, data }) =>
        SourceFailureReport.make({
          ...common,
          key: "project:" + data.project,
          code,
          data,
          repairs: [operation],
        }),
      ),
    ),
  );
