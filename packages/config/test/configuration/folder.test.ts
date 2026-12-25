import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { Effect, Equal, FileSystem, Layer, Logger, Option } from "effect";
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

it.effect("imports the efforts that earlier versions sent, and any other effort as written", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* ConfigurationFolder;
    const directory = yield* fs.makeTempDirectoryScoped();
    const root = InstanceDirectory.make(directory);
    const instance = yield* fixture;
    yield* folder.export(root, instance);
    const agent = (harness: string, effort: string, decision: string) =>
      `---\nharness: ${harness}\nmodel: openai/gpt-test\neffort: ${effort}\ndecision: { model: openai/gpt-test, effort: ${decision} }\n---\nWork.\n`;
    yield* fs.writeFileString(`${root}/agents/claude.md`, agent("claude", "off", "minimal"));
    yield* fs.writeFileString(`${root}/agents/codex.md`, agent("codex", "off", "persistent"));
    yield* fs.writeFileString(`${root}/agents/pi.md`, agent("pi", "off", "minimal"));
    const source = yield* fs.readFileString(`${root}/usine.yaml`);
    const writeSupervisor = (effort: string) =>
      fs.writeFileString(
        `${root}/usine.yaml`,
        source.replace(
          /^settings:$/mu,
          `settings:\n  supervisor: { harness: claude, model: claude-sonnet-5-5, effort: ${effort} }`,
        ),
      );
    const warnings: Array<unknown> = [];
    const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(message);
    });
    yield* writeSupervisor("minimal");
    const { agents, config } = yield* folder.load(root).pipe(Effect.withLogger(logger));
    expect(Option.map(config.settings.supervisor, ({ effort }) => effort)).toEqual(
      Option.some("low"),
    );
    // The folder loads its files concurrently, so the order of the warnings can change.
    const replaced =
      "Imported the effort that earlier versions sent to the harness; write it in the file";
    expect(new Set(warnings)).toEqual(
      new Set([
        [replaced, { file: "usine.yaml", effort: "minimal", sent: "low" }],
        [replaced, { file: "agents/claude.md", effort: "minimal", sent: "low" }],
        [replaced, { file: "agents/codex.md", effort: "off", sent: "none" }],
      ]),
    );
    expect(
      agents.map(({ name, effort, decision }) => [
        name,
        effort,
        ...Option.toArray(Option.map(decision, (brain) => brain.effort)),
      ]),
    ).toEqual([
      ["claude", "off", "low"],
      ["codex", "none", "persistent"],
      ["developer", "persistent"],
      ["pi", "off", "minimal"],
    ]);

    yield* writeSupervisor("persistent");
    const written = yield* folder.load(root);
    expect(Option.map(written.config.settings.supervisor, ({ effort }) => effort)).toEqual(
      Option.some("persistent"),
    );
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
