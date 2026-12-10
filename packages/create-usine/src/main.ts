#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { ReleaseVersion } from "@usine/core/upgrade";
import { Console, Effect, FileSystem, Layer, Match, Path, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { detectInstaller, scaffold, Template } from "./scaffold.ts";

const Release = Schema.fromJsonString(
  Schema.Struct({ version: ReleaseVersion, serverVersion: ReleaseVersion }),
);
const main = Effect.scoped(
  Effect.gen(function* () {
    const context = yield* Layer.build(NodeServices.layer);
    return yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const release = yield* fs
        .readFileString(fileURLToPath(new URL("./release.json", import.meta.url)))
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Release)));
      const command = Command.make(
        "create-usine",
        {
          folder: Argument.String("folder").pipe(Argument.withSchema(Schema.NonEmptyString)),
          template: Flag.Literals("template", Template.literals).pipe(
            Flag.withAlias("t"),
            Flag.withDefault("empty"),
            Flag.withDescription("Starter configuration template to write (empty or essential)."),
          ),
        },
        ({ folder, template }) =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const directory = InstanceDirectory.make(path.resolve(folder));
            const installer = yield* detectInstaller(directory);
            yield* scaffold(directory, release.serverVersion, installer, template).pipe(
              Effect.scoped,
            );
            const next = installer === "npm" ? "npm run usine -- up" : "pnpm usine up";
            const message = Match.value(template).pipe(
              Match.when(
                "essential",
                () =>
                  `\nOpen ${directory} in your terminal, replace YOUR_ORG/YOUR_REPO in usine.yaml, then start setup:\n\n  ${next}\n`,
              ),
              Match.when(
                "empty",
                () => `\nOpen ${directory} in your terminal, then start setup:\n\n  ${next}\n`,
              ),
              Match.exhaustive,
            );
            yield* Console.log(message);
          }),
      ).pipe(
        Command.withDescription("Create an instance folder and install a pinned usine server."),
      );
      return yield* Command.run(command, { version: release.version });
    }).pipe(Effect.provideContext(context));
  }),
).pipe(
  Effect.catchTag("ScaffoldError", (error) =>
    Console.error(`${error.directory}: ${error.message}`).pipe(
      Effect.andThen(
        Effect.sync(() => {
          process.exitCode = 1;
        }),
      ),
    ),
  ),
);

NodeRuntime.runMain(main);
