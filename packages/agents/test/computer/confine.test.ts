import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Result, Schema } from "effect";
import { checkedCall } from "../../src/harness/claude/confine.ts";

const servers = [{ name: "usine" }];

const describeCall = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** Checks whether `checkedCall` refuses each of `calls` in `cwd`. */
const expectRefused = (
  cwd: string,
  calls: ReadonlyArray<readonly [name: string, input: unknown]>,
  expected: boolean,
) =>
  Effect.forEach(calls, ([name, input]) =>
    Effect.gen(function* () {
      const checked = yield* Effect.promise(() => checkedCall(cwd, servers, name, input));
      const call = yield* describeCall([name, input]);
      assert.strictEqual(Result.isFailure(checked), expected, call);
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
        ["Grep", { pattern: " return " }],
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

  it.effect("opens the path that was checked, whatever Claude Code makes of the model's", () =>
    Effect.gen(function* () {
      const { root, cwd } = yield* workspace;
      const fs = yield* FileSystem.FileSystem;
      const real = yield* fs.realPath(cwd);
      yield* fs.symlink("app", `${cwd}/acme/current`);
      const opened = [
        [
          "Read",
          { file_path: "acme/current/README.md", limit: 5 },
          { file_path: `${real}/acme/app/README.md` },
        ],
        ["Grep", { pattern: "usine", path: "acme/current" }, { path: `${real}/acme/app` }],
        ["Glob", { pattern: "*.md", path: "acme/current" }, { path: `${real}/acme/app` }],
        [
          "Glob",
          { pattern: `${cwd}/acme/current/*.md` },
          { path: `${real}/acme/app`, pattern: "*.md" },
        ],
      ] as const;
      for (const [name, input, expected] of opened) {
        const checked = yield* Effect.promise(() => checkedCall(cwd, servers, name, input));
        assert.deepStrictEqual(checked, Result.succeed(expected));
      }
      // Claude Code trims a path and composes its characters, so each of these opens another file.
      yield* fs.symlink(root, `${cwd}/acme/caf\u00e9`);
      const changed = [
        ["Read", { file_path: `${cwd}/acme/app/README.md ` }],
        ["Read", { file_path: "acme/cafe\u0301/secret" }],
        ["Grep", { pattern: "x", path: ` ${root}` }],
        ["Grep", { pattern: "x", path: " ~" }],
        ["Grep", { pattern: "x", path: "acme/app/up " }],
        ["Grep", { pattern: "x", glob: " *.md" }],
        ["Glob", { pattern: ` ${root}/*` }],
        ["Glob", { pattern: "*", path: `\t${root}` }],
      ] as const;
      yield* expectRefused(cwd, changed, true);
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
