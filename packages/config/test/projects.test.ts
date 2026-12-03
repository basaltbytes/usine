import { assert, expect, it } from "@effect/vitest";
import { LoopName } from "@usine/core/loop";
import { Effect, Option, Schema } from "effect";
import { UsineConfig } from "../src/factory.ts";
import { InstancePath } from "../src/file.ts";
import { makeConfigParser } from "../src/parser.ts";
import { makeExpressionEngine } from "@usine/expression/marcbachmann-cel";
import { LoadedInstance } from "../src/instance/instance.ts";
import { LoopFile } from "../src/loop.ts";
import { Selector } from "../src/selector.ts";
import {
  boardLabels,
  boardRepositories,
  labelsForRepository,
  matchesLoop,
  migrateProjects,
  resolveLoopName,
} from "../src/project/operations.ts";
import { configurationDiff, configurationEntities } from "../src/configuration/entities.ts";

const parser = makeConfigParser(makeExpressionEngine());
const legacy = (repositories: ReadonlyArray<string>, names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const config = yield* Schema.decodeEffect(UsineConfig)({
      version: 1,
      repos: repositories.map((name) => ({
        name,
        lanes: [{ name: "Ready", sources: [{ label: "ready" }] }],
      })),
    });
    const agent = yield* parser.parseAgentFile(
      InstancePath.make("agents/developer.md"),
      "---\nharness: codex\nmodel: gpt-6.1-sol\neffort: high\n---\nImplement.\n",
    );
    const loops = yield* Effect.forEach(names, (name) =>
      parser.parseLoopFile(
        InstancePath.make(`loops/${name}.md`),
        "---\ntrigger: { on: issue, if: 'true' }\nagent: developer\n---\nImplement.\n",
      ),
    );
    return LoadedInstance.make({
      config,
      agents: [agent],
      loops,
      invalidAgents: [],
      quarantinedLoops: [],
      warnings: [],
    });
  });

it.effect("restricts a project's loops to its repositories before applying selectors", () =>
  Effect.gen(function* () {
    const original = yield* legacy(["acme/one", "acme/two", "acme/orphan"], ["implement"]);
    const config = yield* Schema.decodeEffect(UsineConfig)({
      version: 2,
      repos: original.config.repos.map(({ name }) => ({ name })),
      projects: [
        {
          id: "workspace",
          name: "Workspace",
          repositories: ["acme/one", "acme/two"],
          lanes: [{ name: "Ready", sources: [{ label: "ready" }] }],
        },
      ],
    });
    const source = original.loops[0];
    if (source === undefined) return yield* Effect.die("fixture loop missing");
    const loop = LoopFile.make({ ...source, name: LoopName.make("workspace/implement") });
    const decodedValue1 = yield* Schema.decodeEffect(Selector)({ repos: ["acme/two"] });
    const selected = LoopFile.make({
      ...loop,
      selector: Option.some(decodedValue1),
    });
    expect(
      config.repos.filter((repo) => matchesLoop(config, loop, repo)).map(({ name }) => name),
    ).toEqual(["acme/one", "acme/two"]);
    expect(
      config.repos.filter((repo) => matchesLoop(config, selected, repo)).map(({ name }) => name),
    ).toEqual(["acme/two"]);
    expect(boardRepositories(config).map(({ name }) => name)).toEqual(["acme/one", "acme/two"]);
    for (const repo of boardRepositories(config))
      expect(labelsForRepository(config, repo.name).map(({ name }) => name)).toContain("ready");
    expect(() =>
      UsineConfig.make({ ...config, projects: [...config.projects, ...config.projects] }),
    ).toThrow();
  }),
);

it.effect(
  "migrates five loops and expands a shared loop into each selected project without changing its body",
  () =>
    Effect.gen(function* () {
      const five = yield* legacy(
        ["basaltbytes/usine"],
        ["start-dev", "review", "fix", "finish", "check"],
      );
      const migrated = yield* Effect.fromResult(migrateProjects(five));
      expect(migrated.config.projects.map(({ id }) => id)).toEqual(["basaltbytes-usine"]);
      expect(migrated.loops.map(({ name }) => name)).toEqual(
        five.loops.map(({ name }) => `basaltbytes-usine/${name}`),
      );
      const decoded = yield* Effect.fromResult(migrateProjects(migrated));
      const valueDecoded2 = configurationEntities(migrated);
      const valueDecoded1 = configurationEntities(decoded);
      expect(configurationDiff(valueDecoded2, valueDecoded1)).toEqual([]);
      const legacyInstance = yield* legacy(["acme/one", "acme/two"], ["start-dev"]);
      const two = yield* Effect.fromResult(migrateProjects(legacyInstance));
      expect(two.loops.map(({ name }) => name)).toEqual([
        "acme-one/start-dev",
        "acme-two/start-dev",
      ]);
      expect(two.loops.map(({ body }) => body)).toEqual(["Implement.\n", "Implement.\n"]);
      expect(Option.isNone(resolveLoopName(two.loops, LoopName.make("start-dev")))).toBe(true);
      expect(resolveLoopName(migrated.loops, LoopName.make("start-dev"))).toEqual(
        Option.some("basaltbytes-usine/start-dev"),
      );
    }),
);

it.effect(
  "lists the declared labels and the labels that the repository's loops check, require, or change when CI passes",
  () =>
    Effect.gen(function* () {
      const config = yield* Schema.decodeEffect(UsineConfig)({
        version: 2,
        labels: [{ name: "ready-for-agent" }],
        repos: [{ name: "acme/one" }, { name: "acme/two" }],
        projects: [
          { id: "one", name: "One", repositories: ["acme/one"] },
          { id: "two", name: "Two", repositories: ["acme/two"] },
        ],
      });
      const agent = yield* parser.parseAgentFile(
        InstancePath.make("agents/developer.md"),
        "---\nharness: codex\nmodel: gpt-6.1-sol\neffort: high\n---\nImplement.\n",
      );
      const loop = (path: string, condition: string, outcome: string) =>
        parser.parseLoopFile(
          InstancePath.make(path),
          `---\ntrigger:\n  on: issue\n  if: >-\n    ${condition}\nagent: developer\n${outcome}---\nImplement.\n`,
        );
      const loops = [
        yield* loop(
          "projects/one/loops/implement.md",
          'item.labels.nodes.exists(label, label.name == "Ready-For-Agent" || label.name == "bug")',
          "outcome_labels: [review-passed]\n",
        ),
        yield* loop(
          "projects/two/loops/triage.md",
          'item.labels.nodes.exists(label, label.name == "wontfix")',
          "ci:\n  fix_loop: fix\n  timeout_seconds: 60\n  on_green:\n    - { item: item.number, add: [ready-to-merge], remove: [Ready-For-Agent, needs-triage] }\n",
        ),
      ];
      const instance = LoadedInstance.make({
        config,
        agents: [agent],
        loops,
        invalidAgents: [],
        quarantinedLoops: [],
        warnings: yield* parser.configWarnings(config, loops),
      });
      const [one, two] = config.repos;
      assert(one !== undefined && two !== undefined);
      expect(boardLabels(instance, one)).toEqual(["ready-for-agent", "bug", "review-passed"]);
      expect(boardLabels(instance, two)).toEqual([
        "ready-for-agent",
        "wontfix",
        "ready-to-merge",
        "needs-triage",
      ]);
    }),
);
