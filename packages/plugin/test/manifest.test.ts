import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { SecretId } from "../src/host.ts";
import { manifestJson } from "../src/manifest.ts";
import type { Plugin } from "../src/plugin.ts";
import type { StreamDescriptor } from "../src/stream.ts";
import { MAX_WEBHOOK_BODY } from "../src/webhook.ts";
import { pingStream, samplePlugin } from "./sample.ts";

const withStream = (stream: StreamDescriptor): Plugin<{ readonly host: string }> => ({
  ...samplePlugin(),
  streams: [stream],
});

describe("manifestJson", () => {
  it.effect("encodes everything but the layer and the settings check as JSON", () =>
    Effect.gen(function* () {
      const manifest = yield* manifestJson(samplePlugin());
      expect(new Set(Object.keys(manifest))).toEqual(
        new Set([
          "egress",
          "factoryEvents",
          "messages",
          "name",
          "operations",
          "secrets",
          "settings",
          "streams",
          "uses",
          "webhook",
        ]),
      );
      expect(manifest).toMatchObject({
        name: "test",
        settings: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: { host: { type: "string" } },
        },
        secrets: [{ id: "token", description: "The API token", required: true }],
        egress: ["api.example.com"],
        uses: [],
        factoryEvents: [],
        messages: [
          {
            code: "test.refused",
            data: { type: "object", required: ["host", "status"] },
            template: "{host} answered {status}.",
            title: "{host} refused the ping",
          },
          { code: "test.untitled", title: null },
          { code: "test.recheck" },
        ],
        webhook: { signature: { scheme: "bearer", secret: "token" }, maxBody: 1024 },
        operations: [
          {
            name: "test.recheck",
            label: "test.recheck",
            parameters: { type: "object", required: ["host"] },
            permission: "operate",
            scope: "instance",
            confirm: true,
          },
        ],
      });
      expect(manifest.streams).toEqual([
        {
          name: "test.ping",
          label: "ping",
          settings: expect.objectContaining({ properties: { interval: expect.any(Object) } }),
          settingFields: [{ key: "interval", label: "Interval", default: 60 }],
          environment: {
            types: [{ name: "Ping", fields: [{ name: "at", type: "string", nullable: false }] }],
            variables: [{ name: "item", type: "Ping" }],
          },
          condition: "required",
          repository: "source",
          subject: "none",
          labels: false,
          pullRequest: false,
          backfill: false,
          loopKeys: [],
        },
      ]);
      expect(Schema.is(Schema.Json)(manifest)).toBe(true);
    }),
  );

  it.effect("fails for a descriptor that holds a function", () =>
    Effect.gen(function* () {
      const handler = { matches: () => true };
      const error = yield* Effect.flip(manifestJson(withStream({ ...pingStream, ...handler })));
      expect(error).toMatchObject({ _tag: "ManifestEncodingError", plugin: "test" });
      expect(error.message).toContain("matches");
    }),
  );

  it.effect("fails for a plugin or a catalog entry that holds a function", () =>
    Effect.gen(function* () {
      const plugin = samplePlugin();
      const formatter = { format: (host: string) => host };
      const handler = { migrate: () => Effect.void };
      const extraHandler = yield* Effect.flip(manifestJson({ ...plugin, ...handler }));
      expect(extraHandler.message).toContain("migrate");
      const extraFormatter = yield* Effect.flip(
        manifestJson({
          ...plugin,
          messages: plugin.messages.map((entry) => ({ ...entry, ...formatter })),
        }),
      );
      expect(extraFormatter.message).toContain("format");
    }),
  );

  it.effect("encodes an hmac-sha256 webhook's prefix, and refuses a body limit over 25 MiB", () =>
    Effect.gen(function* () {
      const plugin = samplePlugin();
      const hmac = yield* manifestJson({
        ...plugin,
        webhook: Option.some({
          signature: {
            scheme: "hmac-sha256",
            header: "x-hub-signature-256",
            prefix: Option.some("sha256="),
            secret: SecretId.make("token"),
          },
          maxBody: MAX_WEBHOOK_BODY,
        }),
      });
      expect(hmac.webhook).toEqual({
        signature: {
          scheme: "hmac-sha256",
          header: "x-hub-signature-256",
          prefix: "sha256=",
          secret: "token",
        },
        maxBody: MAX_WEBHOOK_BODY,
      });
      const none = yield* manifestJson({ ...plugin, webhook: Option.none() });
      expect(none.webhook).toBeNull();
      const oversized = yield* Effect.flip(
        manifestJson({
          ...plugin,
          webhook: Option.some({
            signature: { scheme: "bearer", secret: SecretId.make("token") },
            maxBody: MAX_WEBHOOK_BODY + 1,
          }),
        }),
      );
      expect(oversized.message).toContain("maxBody");
    }),
  );
});
