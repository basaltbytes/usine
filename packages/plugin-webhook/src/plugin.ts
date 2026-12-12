import { ItemRef } from "@usine/core/item";
import { definePlugin, PluginName } from "@usine/plugin";
import {
  BoundEffect,
  EFFECT_MOMENTS,
  type EffectContext,
  EffectHandlers,
  EffectName,
  type EffectPlan,
  EffectRefusedError,
  type EffectSpec,
  runValues,
} from "@usine/plugin/effect";
import { PluginSettings, PluginHttp, PluginSecrets, SecretId } from "@usine/plugin/host";
import { Operations } from "@usine/plugin/operation";
import { Sources } from "@usine/plugin/source";
import { Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpClientRequest } from "effect/http";

const endpointUrl = Schema.String.check(
  Schema.makeFilter((value) => {
    const url = URL.parse(value);
    return (
      (url !== null &&
        url.username === "" &&
        url.password === "" &&
        (url.protocol === "https:" ||
          (url.protocol === "http:" &&
            (["[::1]", "localhost"].includes(url.hostname) ||
              /^127(?:\.\d+){3}$/u.test(url.hostname))))) ||
      "Expected an HTTPS URL or a loopback HTTP URL without credentials"
    );
  }),
);
const Endpoint = Schema.Struct({
  url: endpointUrl,
  auth: Schema.optionalKey(Schema.Struct({ scheme: Schema.Literal("bearer"), secret: SecretId })),
});
const Settings = Schema.Struct({
  endpoints: Schema.Record(Schema.String, Endpoint).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
});
const Arguments = Schema.Struct({
  endpoint: Schema.NonEmptyString.check(
    Schema.makeFilter((value) => !value.includes("{{") || "Expected a literal endpoint name"),
  ),
  body: Schema.optionalKey(Schema.JsonObject),
});
const name = EffectName.make("webhook.post");
const spec: EffectSpec<typeof Arguments.Type> = {
  name,
  args: Arguments,
  moments: EFFECT_MOMENTS,
  streams: "any",
  templated: true,
  idempotent: false,
  revertible: false,
  instructions: Option.none(),
};
const plan: EffectPlan<typeof Arguments.Type> = {
  check({ endpoint }, { settings }) {
    if (Option.isNone(settings)) return [];
    const configured = Schema.decodeOption(Settings)(settings.value);
    return Option.exists(configured, (value) => Object.hasOwn(value.endpoints, endpoint))
      ? []
      : [{ path: ["endpoint"], message: `Unknown webhook endpoint ${endpoint}` }];
  },
  bind({ endpoint, body }, context) {
    return Option.some(
      BoundEffect.make({
        effect: name,
        target: Option.none(),
        args: {
          endpoint,
          body: body ?? {
            run: runValues(context),
            item: Option.getOrNull(Option.flatMap(context.item, Schema.encodeOption(ItemRef))),
            repository: context.workRepository,
          },
        },
      }),
    );
  },
};
const refuse = (message: string) => EffectRefusedError.make({ message });
const handlers = Layer.effect(
  EffectHandlers,
  Effect.gen(function* () {
    const { endpoints } = yield* PluginSettings<typeof Settings.Type>();
    const http = yield* PluginHttp;
    const secrets = yield* PluginSecrets;
    const apply = Effect.fn("Webhook.post")(function* (bound: BoundEffect, context: EffectContext) {
      const { endpoint, body } = yield* Schema.decodeUnknownEffect(Arguments)(bound.args, {
        onExcessProperty: "error",
      }).pipe(Effect.mapError((error) => refuse(error.message)));
      yield* Effect.annotateCurrentSpan({ endpoint, key: context.key, runId: context.run.id });
      const destination = Object.hasOwn(endpoints, endpoint) ? endpoints[endpoint] : undefined;
      if (destination === undefined) return yield* refuse(`Unknown webhook endpoint ${endpoint}`);
      const { url, auth } = destination;
      let request = HttpClientRequest.post(url).pipe(
        HttpClientRequest.setHeaders({
          "Usine-Delivery": context.key,
          "Usine-Origin": context.instance,
        }),
        HttpClientRequest.bodyJsonUnsafe(body),
      );
      if (auth !== undefined) {
        const token = yield* secrets
          .get(auth.secret)
          .pipe(Effect.mapError((error) => refuse(error.message)));
        if (Option.isNone(token)) return yield* refuse(`Missing secret ${auth.secret}`);
        request = HttpClientRequest.bearerToken(request, Redacted.value(token.value));
      }
      for (let retry = 0; ; retry++) {
        const response = yield* http
          .execute(request)
          .pipe(Effect.timeout("10 seconds"), Effect.result);
        const status = response._tag === "Success" ? response.success.status : 0;
        if (status >= 200 && status < 300) {
          yield* Effect.logInfo("Delivered webhook", { endpoint, key: context.key, status });
          return;
        }
        if (retry === 3 || (status !== 0 && status !== 429 && status < 500))
          return yield* refuse(
            status === 0
              ? `Could not reach webhook endpoint ${endpoint}`
              : `Webhook endpoint ${endpoint} returned HTTP ${status}`,
          );
        yield* Effect.logWarning("Retrying webhook", {
          endpoint,
          key: context.key,
          status,
          retry: retry + 1,
        });
      }
    });
    return new Map([[name, { ...plan, apply, revert: Option.none() }]]);
  }),
);
export const webhookPlugin = definePlugin<typeof Settings.Type>({
  name: PluginName.make("webhook"),
  settings: Settings,
  secrets: [],
  secretSettings: [{ setting: "endpoints.*.auth.secret" }],
  egress: [{ setting: "endpoints.*.url" }],
  effects: [spec],
  effectPlans: new Map([[name, plan]]),
  uses: [],
  streams: [],
  factoryEvents: [],
  operations: [],
  messages: [],
  webhook: Option.none(),
  checkSettings: Option.none(),
  layer: Layer.mergeAll(Sources.none, Operations.none, handlers),
});
export default webhookPlugin;
