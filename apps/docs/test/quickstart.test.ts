import { Harness } from "@usine/core/agent/brain";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { standardLanes } from "@usine/config/board";
import { ConfigurationFolder } from "@usine/config/folder-codec";
import { ConfigParser } from "@usine/config/parser";
import { InstanceDirectory } from "@usine/core/instance";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { Effect, FileSystem, Layer } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { bootstrapCommand, developerAgent } from "../src/quickstart/bootstrap.ts";
import { type QuickstartRoute, quickstartRoutes } from "../src/quickstart/routes.ts";

const bootstrap = InstanceDirectory.make(fileURLToPath(new URL("../quickstart", import.meta.url)));
const folderLayer = ConfigurationFolder.layer.pipe(
  Layer.provide(ConfigParser.layer.pipe(Layer.provide(MarcbachmannCelLayer))),
  Layer.provide(NodeServices.layer),
);

const loadsQuickstart = (root: InstanceDirectory, route: QuickstartRoute) =>
  Effect.gen(function* () {
    const folder = yield* ConfigurationFolder;
    const instance = yield* folder.load(root);
    expect(instance.config.projects.map(({ id, repositories }) => ({ id, repositories }))).toEqual([
      { id: "scratch", repositories: ["octo-quickstart/usine-scratch"] },
    ]);
    // The bootstrap writes the standard lane map, as the lane step saves it by default.
    expect(instance.config.projects.flatMap(({ lanes }) => lanes)).toEqual(standardLanes);
    expect(instance.config.labels.map(({ name }) => name)).toEqual(
      standardLanes.flatMap(({ sources }) =>
        sources.flatMap((source) => ("label" in source ? [source.label] : [])),
      ),
    );
    expect(instance.config.workers.map(({ name, kind }) => ({ name, kind }))).toEqual([
      { name: "local", kind: "local" },
    ]);
    expect(
      instance.agents.map(({ name, harness, model, effort }) => ({ name, harness, model, effort })),
    ).toEqual([
      {
        name: "developer",
        harness: Harness.make(route.harness),
        model: route.model,
        effort: "medium",
      },
    ]);
    expect(instance.loops.map(({ name, agent, approval }) => ({ name, agent, approval }))).toEqual([
      { name: "scratch/first-pr", agent: "developer", approval: "required" },
    ]);
    expect(instance.warnings).toEqual([]);
  });

for (const route of quickstartRoutes) {
  it.effect(`loads the folder that the ${route.label} bootstrap command writes`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const home = yield* fs.makeTempDirectoryScoped();
      const exitCode = yield* spawner.exitCode(
        ChildProcess.make("sh", ["-c", bootstrapCommand(route)], {
          cwd: home,
          env: { HOME: home, GITHUB_LOGIN: "octo-quickstart" },
          extendEnv: true,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "inherit",
        }),
      );
      expect(exitCode).toEqual(0);
      const root = InstanceDirectory.make(`${home}/usine-instance`);
      const committed = (file: string) => fs.readFileString(`${bootstrap}/${file}`);
      const written = (file: string) => fs.readFileString(`${root}/${file}`);
      expect(yield* written(".gitignore")).toEqual(".usine/\n.env\n");
      expect(yield* written("usine.yaml")).toEqual(
        (yield* committed("usine.yaml")).replaceAll("YOUR_GITHUB_LOGIN", "octo-quickstart"),
      );
      expect(yield* written("agents/developer.md")).toEqual(developerAgent(route));
      expect(yield* written("projects/scratch/loops/first-pr.md")).toEqual(
        yield* committed("projects/scratch/loops/first-pr.md"),
      );
      yield* loadsQuickstart(root, route);
    }).pipe(
      Effect.scoped,
      Effect.provide(folderLayer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
  );
}

it.effect("rejects an invalid quickstart file: projects/scratch/loops/first-pr.md", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* ConfigurationFolder;
    const directory = yield* fs.makeTempDirectoryScoped();
    const root = InstanceDirectory.make(directory);
    const file = "projects/scratch/loops/first-pr.md";
    yield* fs.copy(bootstrap, root);
    yield* fs.writeFileString(`${root}/${file}`, "invalid: true\n");
    const failure = yield* folder.load(root).pipe(Effect.flip);
    expect(failure.problems.map(({ file }) => file)).toContain(file);
  }).pipe(Effect.scoped, Effect.provide(folderLayer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
