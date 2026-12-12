import { rawItemRef, type ItemKey } from "@usine/core/item";
import { CursorKey } from "@usine/core/cursor";
import {
  Environment,
  ObjectField,
  ObjectType,
  TypeReference,
  Variable,
} from "@usine/core/expression";
import { MessageCode, MessageTemplate } from "@usine/core/message";
import { PluginName, StreamName } from "@usine/core/plugin";
import { Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import {
  HostPattern,
  PluginCursors,
  PluginFailures,
  PluginHttp,
  PluginSecrets,
  PluginSettings,
  SecretId,
  SourceFailureReport,
} from "../src/host.ts";
import { OperationName, Operations } from "../src/operation.ts";
import { definePlugin } from "../src/plugin.ts";
import { RefreshHint, Sources } from "../src/source.ts";
import type { StreamDescriptor } from "../src/stream.ts";

export const PingSettings = Schema.Struct({ interval: Schema.Int });

export const pingStream: StreamDescriptor<typeof PingSettings.Type> = {
  name: StreamName.make("test.ping"),
  label: "ping",
  settings: PingSettings,
  settingFields: [{ key: "interval", label: "Interval", default: 60 }],
  environment: Environment.make({
    types: [
      ObjectType.make({
        name: "Ping",
        fields: [ObjectField.make({ name: "at", type: TypeReference.make("string") })],
      }),
    ],
    variables: [Variable.make({ name: "item", type: TypeReference.make("Ping") })],
  }),
  condition: "required",
  repository: "source",
  subject: "none",
  labels: false,
  pullRequest: false,
  backfill: false,
  loopKeys: [],
};

export const lastPing = CursorKey.make("last-ping");

export const recheck = OperationName.make("test.recheck");

/**
 * A plugin whose source reads `https://api.example.com/ping` on each refresh, stores the answer in
 * a cursor, and reports `failureCode` when the request fails.
 */
export const samplePlugin = (failureCode: string = "test.refused") =>
  definePlugin({
    name: PluginName.make("test"),
    settings: Schema.Struct({ host: Schema.String }),
    secrets: [{ id: SecretId.make("token"), description: "The API token", required: true }],
    egress: [HostPattern.make("api.example.com")],
    uses: [],
    streams: [pingStream],
    factoryEvents: [],
    messages: [
      {
        code: MessageCode.make("test.refused"),
        data: Schema.Struct({ host: Schema.String, status: Schema.Int }),
        template: MessageTemplate.make("{host} answered {status}."),
        title: Option.some(MessageTemplate.make("{host} refused the ping")),
      },
      {
        code: MessageCode.make("test.untitled"),
        data: Schema.Struct({ host: Schema.String }),
        template: MessageTemplate.make("{host} said nothing."),
        title: Option.none(),
      },
      {
        code: MessageCode.make("test.recheck"),
        data: Schema.Record(Schema.String, Schema.Never),
        template: MessageTemplate.make("Check again now"),
        title: Option.none(),
      },
    ],
    webhook: Option.some({
      signature: { scheme: "bearer", secret: SecretId.make("token") },
      maxBody: 1024,
    }),
    operations: [
      {
        name: recheck,
        label: MessageCode.make("test.recheck"),
        parameters: Schema.Struct({ host: Schema.String }),
        permission: "operate",
        scope: "instance",
        confirm: true,
      },
    ],
    checkSettings: Option.some(
      Effect.map(PluginSettings<{ readonly host: string }>(), ({ host }) =>
        host.length === 0
          ? [{ path: ["host"], code: MessageCode.make("test.refused"), data: { host, status: 0 } }]
          : [],
      ),
    ),
    layer: Layer.effect(
      Sources,
      Effect.gen(function* () {
        const settings = yield* PluginSettings<{ readonly host: string }>();
        const secrets = yield* PluginSecrets;
        const http = yield* PluginHttp;
        const cursors = yield* PluginCursors;
        const failures = yield* PluginFailures;
        const token = yield* secrets.get(SecretId.make("token"));
        const ping = (host: string) =>
          http
            .get(`https://${host}/ping`, {
              headers: {
                authorization: Option.match(token, {
                  onNone: () => "",
                  onSome: (value) => `Bearer ${Redacted.value(value)}`,
                }),
              },
            })
            .pipe(
              Effect.flatMap((response) => response.text),
              Effect.flatMap((body) => cursors.write(lastPing, Schema.String, body)),
              Effect.andThen(failures.replace([])),
              Effect.catchTag("HttpClientError", () =>
                failures.replace([
                  SourceFailureReport.make({
                    key: `ping:${host}`,
                    code: failureCode,
                    data: { host, status: 0 },
                    severity: "warning",
                    repository: Option.none(),
                    loop: Option.none(),
                    repairs: [],
                    cause: Option.none(),
                  }),
                ]),
              ),
            );
        return {
          source: Option.some({
            describe: (key: ItemKey) => rawItemRef(key),
            streams: [pingStream.name],
            run: () => Effect.never,
            current: Option.none(),
            labels: Option.none(),
            approval: Option.none(),
            refresh: RefreshHint.$match({
              Repository: () => ping(settings.host).pipe(Effect.ignore),
              Item: () => ping(settings.host).pipe(Effect.ignore),
            }),
            delivered: Option.some(() => ping(settings.host).pipe(Effect.ignore)),
          }),
        };
      }),
    ).pipe(
      Layer.merge(
        Layer.succeed(Operations, {
          handlers: new Map([
            [
              recheck,
              { run: () => Effect.succeed({ code: MessageCode.make("test.recheck"), data: {} }) },
            ],
          ]),
        }),
      ),
    ),
  });

/** Answers every request with `pong`. */
export const reachable = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response("pong"))),
);
