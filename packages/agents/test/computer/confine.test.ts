import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Option, Schema } from "effect";
import { refusedCall } from "../../src/harness/claude/confine.ts";

const servers = [{ name: "usine" }];

const describeCall = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** Checks whether `refusedCall` refuses each of `calls` in `cwd`. */
const expectRefused = (
  cwd: string,
  calls: ReadonlyArray<readonly [name: string, input: unknown]>,
  expected: boolean,
) =>
  Effect.forEach(calls, ([name, input]) =>
    Effect.gen(function* () {
      const reason = yield* Effect.promise(() => refusedCall(cwd, servers, name, input));
      const call = yield* describeCall([name, input]);
      assert.strictEqual(Option.isSome(reason), expected, call);
    }),
  );

/** A working directory with a source file and links that leave it, beside a secret file. */
const workspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const cwd = `${root}/workspace`;
  yield* fs.makeDirectory(`${cwd}/acme/app`, { recursive: true });
  yield* fs.writeFileString(`${cwd}/acme/app/README.md`, "# acme/app\n");
  yield* fs.writeFileString(`${root}/secret`, "secret\n");
  yield* fs.symlink("../../../secret", `${cwd}/acme/app/leak`);
  yield* fs.symlink("../../..", `${cwd}/acme/app/up`);
  return { root, cwd };
});

describe("a Claude Code session on a member's computer", () => {
  it.effect("reads and searches only inside its working directory", () =>
    Effect.gen(function* () {
      const { root, cwd } = yield* workspace;
      const inside = [
        ["Read", { file_path: `${cwd}/acme/app/README.md` }],
        ["Read", { file_path: "acme/app/README.md" }],
        ["Read", { file_path: `${cwd}/acme/app/missing.md` }],
        ["Grep", { pattern: "../usine" }],
        ["Grep", { pattern: "usine", path: "acme", glob: "*.{md,ts}" }],
        ["Glob", { pattern: "**/*.md" }],
        ["Glob", { pattern: `${cwd}/acme/**/*.md` }],
      ] as const;
      yield* expectRefused(cwd, inside, false);
      const outside = [
        ["Read", { file_path: `${root}/secret` }],
        ["Read", { file_path: "../secret" }],
        ["Read", { file_path: "~/.ssh/id_ed25519" }],
        ["Read", { file_path: `${cwd}-other/file` }],
        ["Read", { file_path: `${cwd}/acme/app/leak` }],
        ["Read", { file_path: `${cwd}/acme/app/up/secret` }],
        ["Read", {}],
        ["Grep", { pattern: "x", path: root }],
        ["Grep", { pattern: "x", path: "acme/app/up" }],
        ["Grep", { pattern: "x", glob: "../*" }],
        ["Glob", { pattern: `${root}/*` }],
        ["Glob", { pattern: "../*" }],
        ["Glob", { pattern: "*", path: "acme/app/up" }],
        ["Glob", { pattern: "acme/app/up/*" }],
        ["Glob", { pattern: `{acme,${root}}/*` }],
      ] as const;
      yield* expectRefused(cwd, outside, true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("runs the turn's usine tools, and no tool that writes or runs a command", () =>
    Effect.gen(function* () {
      const { cwd } = yield* workspace;
      yield* expectRefused(cwd, [["mcp__usine__listRuns", {}]], false);
      const file = `${cwd}/acme/app/README.md`;
      const writes = [
        ["Edit", { file_path: file, old_string: "a", new_string: "b" }],
        ["Write", { file_path: file, content: "" }],
        ["Bash", { command: "cat README.md" }],
        ["WebFetch", { url: "https://example.com" }],
        ["mcp__other__run", {}],
      ] as const;
      yield* expectRefused(cwd, writes, true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
