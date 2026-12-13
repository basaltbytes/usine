import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { manifestJson } from "@usine/plugin/manifest";
import { Effect, FileSystem, Path, Schema } from "effect";
import defaultPlugin, { schedulePlugin } from "../src/plugin.ts";

const Manifest = Schema.Struct({
  dependencies: Schema.Record(Schema.String, Schema.String),
  peerDependencies: Schema.Record(Schema.String, Schema.String),
});

describe("@usine/plugin-schedule", () => {
  it.effect("exports the schedule plugin as default, with no host service and no webhook", () =>
    Effect.gen(function* () {
      expect(defaultPlugin).toBe(schedulePlugin);
      const manifest = yield* manifestJson(schedulePlugin);
      expect(manifest.name).toBe("schedule");
      expect(manifest.uses).toEqual([]);
      expect(manifest.egress).toEqual([]);
      expect(manifest.webhook).toBeNull();
      expect(manifest.streams.map(({ name }) => name)).toEqual(["schedule"]);
      expect(manifest.messages.map(({ code }) => code)).toEqual([
        "schedule.cron_failed",
        "schedule.tick_failed",
      ]);
    }),
  );

  it.effect("depends on @usine/core and @usine/plugin, and imports no other @usine package", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = path.join(import.meta.dirname, "..");
      const manifest = yield* fs
        .readFileString(path.join(root, "package.json"))
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))));
      const usine = [
        ...Object.keys(manifest.dependencies),
        ...Object.keys(manifest.peerDependencies),
      ].filter((name) => name.startsWith("@usine/"));
      expect(usine).toEqual(["@usine/core", "@usine/plugin"]);
      expect(Object.keys(manifest.peerDependencies)).toEqual(["@usine/plugin", "effect"]);

      const sources = yield* fs.readDirectory(path.join(root, "src"), { recursive: true });
      const imported = new Set<string>();
      for (const file of sources.filter((name) => name.endsWith(".ts"))) {
        const text = yield* fs.readFileString(path.join(root, "src", file));
        for (const [, specifier] of text.matchAll(/from "(@usine\/[^/"]+)/gu)) {
          if (specifier !== undefined) imported.add(specifier);
        }
      }
      expect([...imported].sort()).toEqual(["@usine/core", "@usine/plugin"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
