import { InstanceDirectory } from "@usine/core/instance";
import { Context, Effect, FileSystem, Layer, Option, Path, Result } from "effect";
import { type AgentFile, InvalidAgent } from "./agent.ts";
import { ConfigFileError, FactoryConfigError, InstancePath } from "./file.ts";
import { LoadedInstance } from "./instance/instance.ts";
import { logConfigWarnings } from "./instance/diagnostics.ts";
import { type LoopFile, type QuarantinedLoop, QuarantinedLoopFile } from "./loop.ts";
import {
  agentReferenceFailure,
  loopReferenceFailure,
  referenceIndex,
} from "./instance/references.ts";
import { ConfigParser } from "./parser.ts";

const FILE_CONCURRENCY = 16;

interface ParsedFile<A> {
  readonly file: InstancePath;
  readonly result: Result.Result<A, ConfigFileError>;
}

const factoryError = (error: ConfigFileError): FactoryConfigError =>
  FactoryConfigError.make({
    file: error.file,
    stage: error.stage,
    message: error.message,
  });

/**
 * The service that loads an instance folder. An invalid `usine.yaml` fails the load; an invalid
 * loop is quarantined.
 */
export class InstanceFolder extends Context.Service<
  InstanceFolder,
  {
    /**
     * Reads `root` as one snapshot. Invalid agents and loops become diagnostics; registry,
     * settings, or directory-read failures fail the load with `FactoryConfigError`.
     */
    readonly load: (root: InstanceDirectory) => Effect.Effect<LoadedInstance, FactoryConfigError>;
  }
>()("@usine/config/instance-folder/InstanceFolder") {
  /** Provides folder inspection using `FileSystem`, `Path`, and `ConfigParser`. */
  static readonly layer = Layer.effect(
    InstanceFolder,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parser = yield* ConfigParser;

      const readFile = Effect.fn("InstanceFolder.readFile")(
        (absolutePath: string, file: InstancePath): Effect.Effect<string, ConfigFileError> =>
          fileSystem.readFileString(absolutePath).pipe(
            Effect.mapError((error) =>
              ConfigFileError.make({
                file,
                stage: "read",
                expression: Option.none(),
                message: error.message,
              }),
            ),
          ),
      );

      const markdownFiles = Effect.fn("InstanceFolder.markdownFiles")(
        (
          root: InstanceDirectory,
          directory: string,
        ): Effect.Effect<ReadonlyArray<string>, FactoryConfigError> =>
          fileSystem.readDirectory(path.join(root, directory)).pipe(
            Effect.mapBoth({
              onSuccess: (files) => files.filter((file) => file.endsWith(".md")).sort(),
              onFailure: (error) =>
                FactoryConfigError.make({
                  file: InstancePath.make(directory),
                  stage: "read",
                  message: error.message,
                }),
            }),
          ),
      );

      const loadMarkdownFiles = <A>(
        root: InstanceDirectory,
        directory: string,
        parseFile: (file: InstancePath, source: string) => Effect.Effect<A, ConfigFileError>,
      ): Effect.Effect<ReadonlyArray<ParsedFile<A>>, FactoryConfigError> =>
        Effect.gen(function* () {
          const files = yield* markdownFiles(root, directory);
          return yield* Effect.forEach(
            files,
            (name) => {
              const file = InstancePath.make(`${directory}/${name}`);
              return readFile(path.join(root, file), file).pipe(
                Effect.flatMap((source) => parseFile(file, source)),
                Effect.result,
                Effect.map((result): ParsedFile<A> => ({ file, result })),
              );
            },
            { concurrency: FILE_CONCURRENCY },
          );
        });

      return {
        load: Effect.fn("InstanceFolder.load")(
          (root: InstanceDirectory): Effect.Effect<LoadedInstance, FactoryConfigError> =>
            Effect.gen(function* () {
              const configFile = InstancePath.make("usine.yaml");
              const configSource = yield* readFile(path.join(root, configFile), configFile).pipe(
                Effect.mapError(factoryError),
              );
              const config = yield* parser
                .parseUsineYaml(configFile, configSource)
                .pipe(Effect.mapError(factoryError));
              const parsed = yield* Effect.all(
                {
                  agents: loadMarkdownFiles(root, "agents", parser.parseAgentFile),
                  loops:
                    config.version === 1
                      ? loadMarkdownFiles(root, "loops", parser.parseLoopFile)
                      : Effect.forEach(config.projects, (project) =>
                          loadMarkdownFiles(
                            root,
                            `projects/${project.id}/loops`,
                            parser.parseLoopFile,
                          ),
                        ).pipe(Effect.map((groups) => groups.flat())),
                },
                { concurrency: 2 },
              );

              const workerNames = new Set(config.workers.map(({ name }) => name));
              const agents: Array<AgentFile> = [];
              const invalidAgents: Array<InvalidAgent> = [];
              for (const entry of parsed.agents) {
                if (Result.isFailure(entry.result)) {
                  invalidAgents.push(
                    InvalidAgent.make({ file: entry.file, error: entry.result.failure }),
                  );
                  continue;
                }
                const referenceFailure = agentReferenceFailure(entry.file, entry.result.success, {
                  workerNames,
                });
                if (Option.isSome(referenceFailure)) {
                  invalidAgents.push(
                    InvalidAgent.make({ file: entry.file, error: referenceFailure.value }),
                  );
                } else agents.push(entry.result.success);
              }

              const references = referenceIndex(config, agents);

              const loops: Array<LoopFile> = [];
              const quarantinedLoops: Array<QuarantinedLoop> = [];
              for (const entry of parsed.loops) {
                if (Result.isFailure(entry.result)) {
                  quarantinedLoops.push(
                    QuarantinedLoopFile.make({ file: entry.file, error: entry.result.failure }),
                  );
                  continue;
                }
                const parsedLoop = entry.result.success;
                const referenceFailure = parser
                  .invalidEffects(
                    entry.file,
                    parsedLoop,
                    Object.fromEntries(
                      Object.entries(config.plugins).map(([key, value]) => [key, value.settings]),
                    ),
                  )
                  .pipe(
                    Option.orElse(() => loopReferenceFailure(entry.file, parsedLoop, references)),
                  );
                if (Option.isSome(referenceFailure)) {
                  quarantinedLoops.push(
                    QuarantinedLoopFile.make({ file: entry.file, error: referenceFailure.value }),
                  );
                } else loops.push(entry.result.success);
              }
              yield* Effect.forEach(
                invalidAgents,
                ({ file, error }) =>
                  Effect.logWarning(
                    "Agent file left out of the roster; Loops that use it are quarantined",
                    { file, stage: error.stage, message: error.message },
                  ),
                { discard: true },
              );
              yield* Effect.forEach(
                quarantinedLoops,
                ({ file, error }) =>
                  Effect.logWarning("Loop quarantined; it opens no Runs until its file is fixed", {
                    file,
                    stage: error.stage,
                    message: error.message,
                    expression: Option.getOrUndefined(error.expression),
                  }),
                { discard: true },
              );
              yield* Effect.annotateCurrentSpan({
                loops: loops.length,
                quarantinedLoops: quarantinedLoops.length,
                invalidAgents: invalidAgents.length,
              });

              const warnings = yield* parser.configWarnings(config, loops).pipe(
                Effect.catch((error) =>
                  Effect.logError(
                    "Config warning analysis failed; loaded the valid instance without warnings",
                    {
                      errorTag: error._tag,
                      expression: error.source,
                      message: error.message,
                    },
                  ).pipe(Effect.as([])),
                ),
              );
              yield* logConfigWarnings(warnings);

              return LoadedInstance.make({
                config,
                agents,
                invalidAgents,
                loops,
                quarantinedLoops,
                warnings,
              });
            }),
        ),
      };
    }),
  );
}
