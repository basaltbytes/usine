import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { Effect, Equal, FileSystem, Layer, Option } from "effect";
import { LoadedInstance } from "../../src/instance/instance.ts";
import { RETIRED_EFFORT_MESSAGE } from "../../src/brain-form.ts";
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

const inFolder = ConfigurationFolder.layer.pipe(
  Layer.provide(testParserLayer),
  Layer.provideMerge(NodeServices.layer),
);

/** Writes the fixture to a folder, with an agent and a supervisor whose brains have `options`. */
const brainFolder = Effect.fnUntraced(function* (options: string) {
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* ConfigurationFolder;
  const directory = yield* fs.makeTempDirectoryScoped();
  const root = InstanceDirectory.make(directory);
  const instance = yield* fixture;
  yield* folder.export(root, instance);
  yield* fs.writeFileString(
    `${root}/agents/claude.md`,
    `---\nharness: claude\nmodel: claude-opus-5-5\n${options}\ndecision: { model: claude-haiku-5-5, ${options} }\n---\nWork.\n`,
  );
  const source = yield* fs.readFileString(`${root}/usine.yaml`);
  yield* fs.writeFileString(
    `${root}/usine.yaml`,
    source.replace(
      /^settings:$/mu,
      `settings:\n  supervisor: { harness: claude, model: claude-sonnet-5-5, ${options} }`,
    ),
  );
  return { root, folder };
});

// Catches a codec that drops an effort or an option that the catalog doesn't list.
it.effect("imports and exports the options of an agent, its decisions, and the supervisor", () =>
  Effect.gen(function* () {
    const { root, folder } = yield* brainFolder(
      "options: { effort: persistent, fast: true, tier: flex }",
    );
    const options = { effort: "persistent", fast: true, tier: "flex" };
    for (let pass = 0; pass < 2; pass += 1) {
      const loaded = yield* folder.load(root);
      const agent = loaded.agents.find(({ name }) => name === "claude");
      expect(agent?.options).toEqual(options);
      expect(Option.map(agent?.decision ?? Option.none(), (brain) => brain.options)).toEqual(
        Option.some(options),
      );
      expect(Option.map(loaded.config.settings.supervisor, (brain) => brain.options)).toEqual(
        Option.some(options),
      );
      yield* folder.export(root, loaded);
    }
  }).pipe(Effect.scoped, Effect.provide(inFolder)),
);

// Catches an import that takes the key of earlier versions, or a refusal that doesn't say what to write.
it.effect("refuses a folder whose brains have the effort key of earlier versions", () =>
  Effect.gen(function* () {
    const { root, folder } = yield* brainFolder("effort: high");
    const { problems } = yield* folder.load(root).pipe(Effect.flip);
    expect(problems.map(({ file, details }) => [file, details])).toEqual([
      [
        "usine.yaml",
        [{ path: ["settings", "supervisor", "effort"], message: RETIRED_EFFORT_MESSAGE }],
      ],
      [
        "agents/claude.md",
        [
          { path: ["effort"], message: RETIRED_EFFORT_MESSAGE },
          { path: ["decision", "effort"], message: RETIRED_EFFORT_MESSAGE },
        ],
      ],
    ]);
    expect(RETIRED_EFFORT_MESSAGE).toContain("options: { effort: high }");
  }).pipe(Effect.scoped, Effect.provide(inFolder)),
);

// Catches a parser that drops a misspelled key beside valid options without a word.
it.effect("refuses a misspelled key beside the options of an agent and its decisions", () =>
  Effect.gen(function* () {
    const { root, folder } = yield* brainFolder("options: { effort: high }");
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(
      `${root}/agents/claude.md`,
      "---\nharness: claude\nmodel: claude-opus-5-5\noptions: { effort: high }\neffrot: low\ndecision: { model: claude-haiku-5-5, options: { effort: high }, effrot: low }\n---\nWork.\n",
    );
    const { problems } = yield* folder.load(root).pipe(Effect.flip);
    expect(
      problems.map(({ file, details }) => [file, (details ?? []).map(({ path }) => path)]),
    ).toEqual([["agents/claude.md", expect.arrayContaining([["effrot"], ["decision", "effrot"]])]]);
  }).pipe(Effect.scoped, Effect.provide(inFolder)),
);
