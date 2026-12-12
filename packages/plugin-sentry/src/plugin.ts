import { MessageCode } from "@usine/plugin/message";
import { definePlugin } from "@usine/plugin";
import { PluginFailures } from "@usine/plugin/host";
import { OperationRefusal, Operations, type OperationHandler } from "@usine/plugin/operation";
import { Preflight, type PluginPreflight } from "@usine/plugin/preflight";
import { Sources } from "@usine/plugin/source";
import { ToolHandlers } from "@usine/plugin/tool";
import { MAX_WEBHOOK_BODY } from "@usine/plugin/webhook";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { SentryClient } from "./client.ts";
import { checkSettings, failed, failure, label, messages, passed, recheck } from "./messages.ts";
import { clientSecret, descriptor, sentry, Settings, token } from "./model.ts";
import { SentrySource } from "./source.ts";
import { handlers, tools } from "./tools.ts";

const layer = Layer.effectContext(
  Effect.gen(function* () {
    const client = yield* SentryClient;
    const polling = yield* SentrySource;
    const failures = yield* PluginFailures;
    const check: Effect.Effect<PluginPreflight> = client.probe().pipe(
      Effect.matchEffect({
        onSuccess: () => Effect.succeed({ _tag: "Passed" } as const),
        onFailure: (error) => {
          const report = failure(client.settings, error);
          return failures.replace([report]).pipe(
            Effect.catch((cause) =>
              Effect.logError("Could not report Sentry preflight", { message: cause.message }),
            ),
            Effect.as({
              _tag: "Degraded",
              findings: [{ code: MessageCode.make(report.code), data: report.data }],
            } as const),
          );
        },
      }),
    );
    const operation: OperationHandler = {
      run: () =>
        client.probe().pipe(
          Effect.matchEffect({
            onFailure: (error) =>
              failures
                .replace([failure(client.settings, error)])
                .pipe(
                  Effect.andThen(
                    Effect.fail(
                      OperationRefusal.make({ code: failed.code, data: { status: error.status } }),
                    ),
                  ),
                ),
            onSuccess: () => polling.recheck.pipe(Effect.as({ code: passed.code, data: {} })),
          }),
          Effect.catchTag("PluginError", (error) =>
            Effect.logError("Sentry recheck failed", { message: error.message }).pipe(
              Effect.andThen(
                Effect.fail(OperationRefusal.make({ code: failed.code, data: { status: 0 } })),
              ),
            ),
          ),
        ),
    };
    return Context.make(Sources, { source: Option.some(polling.source) }).pipe(
      Context.add(Preflight, { check: Option.some(check) }),
      Context.add(Operations, { handlers: new Map([[recheck, operation]]) }),
      Context.add(ToolHandlers, handlers(client)),
    );
  }),
);
export default definePlugin<Settings>({
  name: sentry,
  settings: Settings,
  secrets: [
    {
      id: token,
      required: true,
      description: "Sentry auth token with event:read and, for archive or resolve, event:write.",
    },
    {
      id: clientSecret,
      required: false,
      description: "Client Secret for the Sentry Internal Integration.",
    },
  ],
  egress: [{ setting: "baseUrl" }],
  tools,
  uses: [],
  streams: [descriptor],
  factoryEvents: [],
  messages,
  webhook: Option.some({
    maxBody: MAX_WEBHOOK_BODY,
    signature: {
      scheme: "hmac-sha256",
      header: "sentry-hook-signature",
      prefix: Option.none(),
      secret: clientSecret,
    },
  }),
  operations: [
    {
      name: recheck,
      label: label.code,
      parameters: Schema.Struct({}),
      permission: "admin",
      scope: "instance",
      confirm: false,
    },
  ],
  checkSettings: Option.some(checkSettings),
  layer: layer.pipe(Layer.provide(SentrySource.layer), Layer.provide(SentryClient.layer)),
});
