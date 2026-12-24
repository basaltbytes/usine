import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { Effect, Equal, FileSystem, Layer } from "effect";
import { LoadedInstance } from "../../src/instance/instance.ts";
import { INSTANCE_LABELS_MESSAGE } from "../../src/parser.ts";
import { testParserLayer } from "../support/streams.ts";
import { ConfigurationFolder } from "../../src/configuration/folder.ts";
import { fixture, migratedFixture } from "./support.ts";

it.effect(
  "round-trips every entity kind through the folder format and reports errors across files",
  () =>
    Effect.gen(function* () {
      const fixtureInstance = yield* fixture;
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* ConfigurationFolder;
      const directory = yield* fs.makeTempDirectoryScoped();
      const root = InstanceDirectory.make(directory);

      const original = yield* migratedFixture(fixtureInstance);
      yield* folder.export(root, original);
      const imported = yield* folder.load(root);
      expect(Equal.equals(imported, original)).toBe(true);
      // A project's labels are in usine.yaml, in the project, next to its lanes.
      const exported = yield* fs.readFileString(`${root}/usine.yaml`);
      expect(exported).toContain(
        "    labels:\n      - name: ready\n      - name: needs/review\n        color: A2EEEF\n        description: Waits for a review\n",
      );
      yield* fs.writeFileString(`${root}/usine.yaml`, `${exported}labels:\n  - name: ready\n`);
      const instanceLabels = yield* folder.load(root).pipe(Effect.flip);
      expect(instanceLabels.problems.map(({ file, message }) => ({ file, message }))).toEqual([
        { file: "usine.yaml", message: INSTANCE_LABELS_MESSAGE },
      ]);
      yield* fs.writeFileString(`${root}/usine.yaml`, exported);
      const agent = yield* fs.readFileString(`${root}/agents/developer.md`);
      yield* fs.writeFileString(
        `${root}/agents/developer.md`,
        agent
          .replace("harness: codex", "harness: opencode")
          .replace(/^model: .*$/mu, "model: anthropic/claude-x"),
      );
      const unlisted = yield* folder.load(root).pipe(Effect.flip);
      expect(unlisted.problems.map(({ message }) => message)).toEqual(
        ["local", "fallback"].map((worker) =>
          expect.stringMatching(
            new RegExp(
              `^Agent "developer" on worker "${worker}": .*lacks model-provider \\(OpenCode has no provider "anthropic"`,
              "u",
            ),
          ),
        ),
      );
      const withoutLoops = LoadedInstance.make({ ...original, loops: [] });
      yield* folder.export(root, withoutLoops);
      yield* fs.remove(`${root}/projects`, { recursive: true });
      const reloadedInstance = yield* folder.load(root);
      expect(Equal.equals(reloadedInstance, withoutLoops)).toBe(true);
      const [project] = original.config.projects;
      if (project === undefined) return yield* Effect.die("fixture project missing");
      yield* fs.makeDirectory(`${root}/projects/${project.id}`, { recursive: true });
      yield* fs.writeFileString(`${root}/projects/${project.id}/loops`, "not a directory");
      const unreadable = yield* folder.load(root).pipe(Effect.flip);
      expect(unreadable.problems.map(({ file }) => file)).toContain(`projects/${project.id}/loops`);
      yield* fs.writeFileString(`${root}/usine.yaml`, "version: bad\nrepos: wrong\n");
      yield* fs.writeFileString(`${root}/agents/developer.md`, "broken");
      const failure = yield* folder.load(root).pipe(Effect.flip);
      expect(failure.problems.map(({ file }) => file)).toContain("usine.yaml");
      expect(failure.problems.map(({ file }) => file)).toContain("agents/developer.md");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ConfigurationFolder.layer.pipe(
          Layer.provide(testParserLayer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
