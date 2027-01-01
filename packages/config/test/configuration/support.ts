import { migrateProjects } from "../../src/project/operations.ts";
import { OperatorLogin } from "@usine/core/operator";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { DateTime, Effect, Layer, Option } from "effect";
import { LoadedInstance } from "../../src/instance/instance.ts";
import { DeclaredLabel, GitHubLabelColor, GitHubLabelName } from "@usine/core/label";
import { Project } from "../../src/project/project.ts";
import { UsineConfig } from "../../src/factory.ts";
import { ConfigParser } from "../../src/parser.ts";
import { testStreamsLayer } from "../support/streams.ts";
import { InstancePath } from "../../src/file.ts";
import {
  configurationDiff,
  configurationEntities,
  ConfigurationRevisionNumber,
} from "../../src/configuration/store.ts";

const parserLayer = ConfigParser.layer.pipe(
  Layer.provide(Layer.merge(MarcbachmannCelLayer, testStreamsLayer)),
);
export const parser = Effect.runSync(Effect.provide(ConfigParser, parserLayer));

export const metadata = {
  actor: Option.some(OperatorLogin.make("operator")),
  message: Option.some("Initial configuration"),
  time: DateTime.makeUnsafe("2026-10-28T12:00:00Z"),
};
export const zero = ConfigurationRevisionNumber.make(0);
export const fixture = Effect.gen(function* () {
  const config = yield* parser.parseUsineYaml(
    InstancePath.make("usine.yaml"),
    `version: 1
operator: operator
repos:
  - name: acme/project
    tags: [app]
    lanes:
      - name: Ready
        sources: [{label: ready}]
workers:
  - name: local
    kind: local
  - name: fallback
    kind: local
settings:
  ci_poll_interval: 30
`,
  );
  const agent = yield* parser.parseAgentFile(
    InstancePath.make("agents/developer.md"),
    "---\nharness: codex\nmodel: gpt-6.1-sol\noptions: { effort: persistent }\n---\nImplement the issue.\n",
  );
  const loop = yield* parser.parseLoopFile(
    InstancePath.make("loops/implement.md"),
    `---
trigger:
  on: github.issue
  if: >-
    item.number > 0 &&
    item.title != "This title makes the expression long enough for the YAML writer to fold it"
agent: developer
selector:
  repos: [acme/project]
  tags: [app]
---
Implement #{{ item.number }}.
`,
  );
  return LoadedInstance.make({
    config,
    agents: [agent],
    loops: [loop],
    warnings: [],
    invalidAgents: [],
    quarantinedLoops: [],
  });
});

/** Returns the fixture as projects, each declaring the label of its lane and one more. */
export const migratedFixture = (instance: LoadedInstance) =>
  Effect.map(Effect.fromResult(migrateProjects(instance)), (migrated) =>
    LoadedInstance.make({
      ...migrated,
      config: UsineConfig.make({
        ...migrated.config,
        projects: migrated.config.projects.map((project) =>
          Project.make({
            ...project,
            labels: [
              DeclaredLabel.make({
                name: GitHubLabelName.make("ready"),
                color: Option.none(),
                description: Option.none(),
              }),
              DeclaredLabel.make({
                name: GitHubLabelName.make("needs/review"),
                color: Option.some(GitHubLabelColor.make("A2EEEF")),
                description: Option.some("Waits for a review"),
              }),
            ],
          }),
        ),
      }),
    }),
  );

export const initialChanges = fixture.pipe(
  Effect.map(configurationEntities),
  Effect.map((entities) => configurationDiff([], entities)),
);
