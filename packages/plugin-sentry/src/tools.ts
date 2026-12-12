import { ToolName, ToolRefusedError, type ToolHandler, type ToolSpec } from "@usine/plugin/tool";
import { Effect, Option, Schema } from "effect";
import type { Client } from "./client.ts";
import { IssueId, Slug, stream } from "./model.ts";

const Bounds = Schema.Struct({ projects: Slug.pipe(Schema.NonEmptyArray, Schema.optionalKey) });
const issue = Schema.Struct({ id: Schema.optionalKey(IssueId) });
const event = Schema.Struct({
  ...issue.fields,
  eventId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]+$/u))),
});
const archive = Schema.Struct({
  ...issue.fields,
  until: Schema.optionalKey(Schema.Literals(["escalating", "forever"])),
});
const spec = (
  name: string,
  description: string,
  parameters: ToolSpec["parameters"],
  acts = false,
): ToolSpec => ({
  name: ToolName.make("sentry." + name),
  description,
  parameters,
  acts,
  streams: [stream],
  bounds: Option.some(Bounds),
  result: Schema.Json,
});
export const tools = [
  spec("get_issue", "Read the Sentry issue by ID or the issue of this run.", issue),
  spec("list_events", "List the latest events of a Sentry issue.", issue),
  spec(
    "get_event",
    "Read an issue event including stack frames and breadcrumbs. Defaults to the latest event.",
    event,
  ),
  spec("archive", "Archive an issue until it escalates or forever.", archive, true),
  spec("resolve", "Resolve a Sentry issue.", issue, true),
];
const refuse = (message: string) => ToolRefusedError.make({ message });
export const handlers = (client: Client) =>
  new Map(
    tools.map(({ name }) => {
      const handler: ToolHandler<
        typeof event.Type & typeof archive.Type,
        Schema.Json,
        typeof Bounds.Type
      > = {
        call: Effect.fn("Sentry.tool")(
          function* (args, context) {
            const id =
              args.id ??
              Option.getOrUndefined(Schema.decodeUnknownOption(IssueId)(context.payload.id));
            if (id === undefined) return yield* refuse("Specify a Sentry issue ID.");
            yield* Effect.annotateCurrentSpan({ id, tool: name, callId: context.callId });
            const allowed = Option.match(context.bounds, {
              onNone: () => client.settings.projects,
              onSome: (b) => b.projects ?? client.settings.projects,
            });
            if (allowed.some((project) => !client.settings.projects.includes(project)))
              return yield* refuse("The loop lists an unconfigured Sentry project.");
            const issue = yield* client.read(id);
            if (!allowed.includes(issue.project.slug))
              return yield* refuse("This loop cannot access that Sentry project.");
            if (name === "sentry.get_issue") return issue;
            const path = id + "/";
            const response = yield* name === "sentry.list_events"
              ? client.request(path + "events/", false)
              : name === "sentry.get_event"
                ? client.request(path + "events/" + (args.eventId ?? "latest") + "/", false)
                : client.request(
                    path,
                    false,
                    name === "sentry.resolve"
                      ? { status: "resolved" }
                      : {
                          status: "ignored",
                          substatus:
                            args.until === "forever"
                              ? "archived_forever"
                              : "archived_until_escalating",
                        },
                  );
            if (response.status === 204) return null;
            return yield* response.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
              Effect.mapError(() => refuse("Sentry returned an invalid response.")),
            );
          },
          Effect.mapError((error) => refuse(error.message)),
        ),
      };
      return [name, handler] as const;
    }),
  );
