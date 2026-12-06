import { Harness } from "@usine/core/agent/brain";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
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
    expect(instance.config.settings.webPages).toEqual("essential");
    expect(instance.config.projects.map(({ id, repositories }) => ({ id, repositories }))).toEqual([
      { id: "main", repositories: ["YOUR_ORG/YOUR_REPO"] },
    ]);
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
      { name: "main/implement-issue", agent: "developer", approval: "required" },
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
          env: { HOME: home },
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
      expect(yield* written("usine.yaml")).toEqual(yield* committed("usine.yaml"));
      expect(yield* written("agents/developer.md")).toEqual(developerAgent(route));
      expect(yield* written("projects/main/loops/implement-issue.md")).toEqual(
        yield* committed("projects/main/loops/implement-issue.md"),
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
    yield* fs.copy(bootstrap, root);
    yield* fs.writeFileString(`${root}/${file}`, "invalid: true\n");
    const failure = yield* folder.load(root).pipe(Effect.flip);
    expect(failure.problems.map(({ file }) => file)).toContain(file);
  }).pipe(Effect.scoped, Effect.provide(folderLayer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
