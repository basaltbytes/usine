import { Effect, FileSystem } from "effect";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";

export const directoryFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({
    directory: sqliteTempDirectory(),
    prefix: "usine-config-",
  });
  yield* fs.makeDirectory(`${directory}/agents`);
  yield* fs.makeDirectory(`${directory}/loops`);
  yield* fs.writeFileString(
    `${directory}/usine.yaml`,
    "version: 1\noperator: operator\nrepos: [{ name: acme/project }]\n",
  );
  yield* fs.writeFileString(
    `${directory}/agents/developer.md`,
    "---\nharness: codex\nmodel: gpt-6.1-sol\noptions: { effort: high }\n---\nImplement the issue.\n",
  );
  yield* fs.writeFileString(
    `${directory}/loops/implement.md`,
    "---\ntrigger: { on: github.issue, if: 'true' }\nagent: developer\n---\nImplement #{{ item.number }}.\n",
  );
  return directory;
});
