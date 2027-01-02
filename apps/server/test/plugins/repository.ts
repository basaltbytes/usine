import { Effect, Option } from "effect";
import { runCommand } from "../../src/command.ts";
import type { PluginSource } from "../../src/plugins/source.ts";
import { writePlugin } from "./fixture.ts";

/** Creates a Git repository in `root` that has the plugin `name`, and returns its source. */
export const pluginRepository = Effect.fnUntraced(function* (
  root: string,
  name: string,
  packageName: string,
) {
  const folder = writePlugin(root, packageName, { name, range: "*" });
  const git = (...args: ReadonlyArray<string>) => runCommand("git", args, folder, "30 seconds");
  yield* git("init", "--quiet");
  yield* git("add", "-A");
  yield* git(
    "-c",
    "user.name=usine",
    "-c",
    "user.email=usine@example.com",
    "commit",
    "--quiet",
    "-m",
    "Create the plugin",
  );
  return {
    _tag: "Git",
    repository: `git+file://${folder}`,
    ref: Option.none(),
  } satisfies PluginSource;
});
