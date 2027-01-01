import { Harness } from "@usine/core/agent/brain";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { ConfigurationFolder } from "@usine/config/folder-codec";
import { ConfigParser } from "@usine/config/parser";
import { InstanceDirectory } from "@usine/core/instance";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { EffectRegistry } from "@usine/config/effect";
import { StreamCatalog } from "@usine/config/stream";
import { gitHubPlugin } from "@usine/plugin-github";
import { schedulePlugin } from "@usine/plugin-schedule";
import { Effect, FileSystem, Layer } from "effect";
import {
  developerAgent,
  essentialGitignore,
  essentialImplementLoop,
  essentialUsineYaml,
} from "../src/quickstart/bootstrap.ts";
import { type QuickstartRoute, quickstartRoutes } from "../src/quickstart/routes.ts";

const example = InstanceDirectory.make(
  fileURLToPath(new URL("../../../examples/essential", import.meta.url)),
);
/** The streams of the plugins that ship with the server. */
const bundledStreams = StreamCatalog.make([
  ...gitHubPlugin.streams,
  ...schedulePlugin.streams,
]).pipe(
  Layer.orDie,
  Layer.merge(Layer.succeed(EffectRegistry, { specs: gitHubPlugin.effects ?? [] })),
);

const folderLayer = ConfigurationFolder.layer.pipe(
  Layer.provide(
    ConfigParser.layer.pipe(Layer.provide(Layer.merge(MarcbachmannCelLayer, bundledStreams))),
  ),
  Layer.provide(NodeServices.layer),
);

const loadsQuickstart = (root: InstanceDirectory, route: QuickstartRoute) =>
  Effect.gen(function* () {
    const folder = yield* ConfigurationFolder;
    const instance = yield* folder.load(root);
    expect(instance.config.settings.webPages).toEqual("essential");
    expect(instance.config.projects.map(({ id, repositories }) => ({ id, repositories }))).toEqual([
      { id: "main", repositories: ["YOUR_ORG/YOUR_REPO"] },
    ]);
    expect(instance.config.workers.map(({ name, kind }) => ({ name, kind }))).toEqual([
      { name: "local", kind: "local" },
    ]);
    expect(
      instance.agents.map(({ name, harness, model, options }) => ({
        name,
        harness,
        model,
        options,
      })),
    ).toEqual([
      {
        name: "developer",
        harness: Harness.make(route.harness),
        model: route.model,
        options: { effort: "medium" },
      },
    ]);
    expect(instance.loops.map(({ name, agent, approval }) => ({ name, agent, approval }))).toEqual([
      { name: "main/implement-issue", agent: "developer", approval: "required" },
    ]);
    expect(instance.warnings).toEqual([]);
  });

it.effect("loads the committed examples/essential folder with its Claude Code starter agent", () =>
  Effect.gen(function* () {
    const claudeRoute = quickstartRoutes.find((route) => route.harness === "claude");
    if (claudeRoute === undefined) {
      throw new Error("Expected a Claude Code entry in quickstartRoutes.");
    }
    yield* loadsQuickstart(example, claudeRoute);
  }).pipe(Effect.scoped, Effect.provide(folderLayer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it("keeps local runtime state and secrets out of Git in the essential .gitignore", () => {
  expect(essentialGitignore).toEqual(".usine/\n.env\n");
});

for (const route of quickstartRoutes) {
  it.effect(`loads the quickstart files for ${route.label}`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const root = InstanceDirectory.make(directory);
      yield* fs.makeDirectory(`${root}/agents`, { recursive: true });
      yield* fs.makeDirectory(`${root}/projects/main/loops`, { recursive: true });
      yield* fs.writeFileString(`${root}/.gitignore`, essentialGitignore);
      yield* fs.writeFileString(`${root}/usine.yaml`, essentialUsineYaml);
      yield* fs.writeFileString(`${root}/agents/developer.md`, developerAgent(route));
      yield* fs.writeFileString(
        `${root}/projects/main/loops/implement-issue.md`,
        essentialImplementLoop,
      );
      yield* loadsQuickstart(root, route);
    }).pipe(
      Effect.scoped,
      Effect.provide(folderLayer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
  );
}

it.effect("rejects an invalid quickstart file: projects/main/loops/implement-issue.md", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* ConfigurationFolder;
    const directory = yield* fs.makeTempDirectoryScoped();
    const root = InstanceDirectory.make(directory);
    const file = "projects/main/loops/implement-issue.md";
    yield* fs.copy(example, root);
    yield* fs.writeFileString(`${root}/${file}`, "invalid: true\n");
    const failure = yield* folder.load(root).pipe(Effect.flip);
    expect(failure.problems.map(({ file }) => file)).toContain(file);
  }).pipe(Effect.scoped, Effect.provide(folderLayer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
