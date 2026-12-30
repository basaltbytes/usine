import { assert, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import { InstanceId } from "@usine/core/instance";
import { LoopName } from "@usine/core/loop";
import { RunId } from "@usine/core/run";
import { EffectHandlers, EffectName, EffectKey, type EffectContext } from "@usine/plugin/effect";
import { PluginHttp, PluginSecrets, SecretId } from "@usine/plugin/host";
import { webhookPlugin } from "@usine/plugin-webhook";
import { Clock, Context, Effect, Fiber, Layer, Option, Redacted, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/http";
import { hostContext } from "../../src/plugins/host/host.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { memoryCursorStore } from "../support/polling.ts";
import { repository } from "./support.ts";

it.effect(
  "routes each webhook to its configured host with its own secret and backs off on 429",
  () =>
    Effect.gen(function* () {
      const sent: Array<[number, string, string | undefined]> = [];
      const http = HttpClient.make((request) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          sent.push([now, request.url, request.headers.authorization]);
          return HttpClientResponse.fromWeb(
            request,
            new Response(null, { status: sent.length === 1 ? 429 : 204 }),
          );
        }),
      );
      const failures = yield* SourceFailures;
      const services = { failures, http, cursors: memoryCursorStore().store };
      const tokens = new Map([
        ["ops", Redacted.make("ops-token")],
        ["desk", Redacted.make("desk-token")],
      ]);
      const endpoint = (id: string) => ({
        url: `https://${id}.example.org/notify`,
        auth: { scheme: "bearer", secret: id },
      });
      const ops = endpoint("ops");
      const desk = endpoint("desk");
      const host = (endpoints: Record<string, ReturnType<typeof endpoint>>) =>
        Schema.decodeEffect(webhookPlugin.settings)({ endpoints }).pipe(
          Effect.map((settings) =>
            hostContext({ ...webhookPlugin, messages: [] }, settings, tokens, services),
          ),
        );
      const both = yield* host({ ops, desk });
      const plugin = yield* Layer.build(webhookPlugin.layer).pipe(Effect.provide(both));
      const handler = Context.get(plugin, EffectHandlers).get(EffectName.make("webhook.post"));
      assert(handler !== undefined);
      for (const id of ["desk", "ops"]) {
        const context: EffectContext = {
          instance: InstanceId.make("00000000-0000-4000-8000-000000000001"),
          run: {
            id: RunId.make("run"),
            loop: LoopName.make("notify"),
            attempt: AttemptId.make("attempt"),
          },
          moment: "failed",
          key: EffectKey.make(id),
          outcome: Option.none(),
          item: Option.none(),
          workRepository: repository,
          pullRequest: Option.none(),
          handoff: Option.none(),
          openedIssues: [],
          outputs: Effect.succeed([]),
        };
        const plan = webhookPlugin.effects?.[0]?.plan;
        assert(plan !== undefined);
        const bound = plan.bind({ endpoint: id }, context);
        assert(Result.isSuccess(bound));
        const delivery = yield* Effect.forkScoped(handler.apply(bound.success, context));
        if (id === "desk") yield* TestClock.adjust("250 millis");
        yield* Fiber.join(delivery);
      }
      const limited = yield* host({ ops });
      const denied = yield* Effect.flip(Context.get(limited, PluginHttp).get(desk.url));
      assert.include(denied.message, "egress");
      const secret = yield* Effect.flip(
        Context.get(limited, PluginSecrets).get(SecretId.make("desk")),
      );
      assert.include(secret.message, "doesn't declare");
      assert.deepStrictEqual(sent, [
        [0, desk.url, "Bearer desk-token"],
        [250, desk.url, "Bearer desk-token"],
        [250, ops.url, "Bearer ops-token"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(SourceFailures.layer)),
);
