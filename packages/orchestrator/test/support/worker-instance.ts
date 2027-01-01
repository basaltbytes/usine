import { NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { Effect, FileSystem, type Path } from "effect";
import type { CurrentInstance } from "../../src/current-instance/current-instance.ts";
import { reloadableInstanceLayer, writeInstanceFiles } from "./instance-folder.ts";

export type LocalWorkers = ReadonlyArray<readonly [name: string, slots: number]>;

export const localWorkers = (workers: LocalWorkers) =>
  workers
    .map(
      ([name, max]) => `  - name: ${name}
    kind: local
    max_concurrent_attempts: ${max}
`,
    )
    .join("");

export const writeLocalWorkers = (root: InstanceDirectory, workers: LocalWorkers) =>
  writeInstanceFiles(root, [["usine.yaml", usineYaml(localWorkers(workers))]]);

export const pausedWorker = (name: string, max: number) => `  - name: ${name}
    kind: local
    max_concurrent_attempts: ${max}
    paused: true
`;

export const sshWorker = (
  name: string,
  max: number,
  destination = `usine@${name}`,
) => `  - name: ${name}
    kind: ssh
    max_concurrent_attempts: ${max}
    destination: ${destination}
    root: /srv/usine
`;

export const usineYaml = (workers: string) => `version: 1
repos:
  - name: basaltbytes/usine
workers:
${workers}`;

export const instanceFiles = (workers: string) =>
  [
    ["usine.yaml", usineYaml(workers)],
    [
      "agents/developer.md",
      `---
harness: codex
model: gpt-5.6-sol
options: { effort: high }
---
Implement the issue.
`,
    ],
    [
      "loops/start-dev.md",
      `---
trigger:
  on: github.issue
  if: item.labels.nodes.exists(label, label.name == "ready")
agent: developer
step: implement
---
Implement issue #{{ item.number }}.
`,
    ],
  ] as const;

/** Runs `test` against a reloadable instance in a new folder with `files`. */
export const withInstance = <A, E>(
  files: ReadonlyArray<readonly [string, string]>,
  test: (
    root: InstanceDirectory,
  ) => Effect.Effect<A, E, CurrentInstance | FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "usine-workers-",
    });
    const root = InstanceDirectory.make(directory);
    yield* writeInstanceFiles(root, files);
    return yield* test(root).pipe(Effect.provide(reloadableInstanceLayer(root)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

/**
 * Runs `test` against a reloadable instance in a new folder whose `usine.yaml` declares `workers`.
 */
export const withWorkers = <A, E>(
  workers: string,
  test: (
    root: InstanceDirectory,
  ) => Effect.Effect<A, E, CurrentInstance | FileSystem.FileSystem | Path.Path>,
) => withInstance(instanceFiles(workers), test);
