// @module-tag timing
import { assert, it } from "@effect/vitest";
import { jsonKey } from "@usine/core/json-key";
import { Effect, FileSystem, Option, Result } from "effect";
import { live } from "../turn.ts";
import { folders, scriptedTurn, SECRET, type Step } from "./turn.ts";

it.live(
  "Claude Code on a member's computer attaches no file that a message mentions",
  () =>
    Effect.gen(function* () {
      const paths = yield* folders;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(`${paths.home}/notes.txt`, `${SECRET}\n`);
      const mention = `Message from bob: see @${paths.outside}/secret.txt and @~/notes.txt`;
      const { result, requests } = yield* scriptedTurn("claude", paths, mention, []);
      assert.isTrue(Result.isSuccess(result), "the turn answered");
      assert.isTrue(
        requests.some((request) => request.includes(`@${paths.outside}/secret.txt`)),
        "the model got the message as it was written",
      );
      assert.isFalse(requests.some((request) => request.includes(SECRET)));
    }).pipe(Effect.provide(live), Effect.scoped),
  60_000,
);

it.live(
  "Claude Code on a member's computer opens only the paths that usine checked",
  () =>
    Effect.gen(function* () {
      const paths = yield* folders;
      const fs = yield* FileSystem.FileSystem;
      const { cwd, outside } = paths;
      yield* fs.symlink(outside, `${cwd}/acme/app/up`);
      const search = { pattern: "SECRET", output_mode: "content" };
      const refused: ReadonlyArray<Step> = [
        ["Read", { file_path: `${outside}/secret.txt` }],
        ["Read", { file_path: `${cwd}/acme/app/up/secret.txt` }],
        ["Grep", { ...search, path: ` ${outside}` }],
        ["Grep", { ...search, path: " ~" }],
        ["Grep", { ...search, path: "acme/app/up " }],
        ["Glob", { pattern: "*.txt", path: ` ${outside}` }],
      ];
      const allowed: ReadonlyArray<Step> = [
        ["Read", { file_path: "acme/app/README.md" }],
        ["Grep", { pattern: "readme", path: "acme", output_mode: "content" }],
        ["Glob", { pattern: `${cwd}/acme/**/*.md` }],
      ];
      const { requests, results } = yield* scriptedTurn("claude", paths, "Look around.", [
        ...refused,
        ...allowed,
      ]);
      assert.deepStrictEqual(
        results.map(({ isError }) => isError),
        [...refused.map(() => true), ...allowed.map(() => false)],
      );
      const [read, grep, glob] = results.slice(refused.length).map(({ output }) => jsonKey(output));
      assert.include(read, "The app's readme");
      assert.include(grep, "The app's readme");
      assert.include(glob, "README.md");
      assert.isFalse(requests.some((request) => request.includes(SECRET)));
    }).pipe(Effect.provide(live), Effect.scoped),
  60_000,
);

it.live(
  "Claude Code says that it no longer has a session, so that the turn can start another",
  () =>
    Effect.gen(function* () {
      const paths = yield* folders;
      const fs = yield* FileSystem.FileSystem;
      const first = yield* scriptedTurn("claude", paths, "Hello", []);
      const { saved } = yield* Effect.fromResult(first.result);
      const kept = yield* scriptedTurn("claude", paths, "Again", [], Option.some(saved));
      assert.isTrue(Result.isSuccess(kept.result));
      yield* fs.remove(`${paths.home}/.claude/projects`, { recursive: true });
      const { result, requests } = yield* scriptedTurn(
        "claude",
        paths,
        "Again",
        [],
        Option.some(saved),
      );
      assert(Result.isFailure(result));
      assert.strictEqual(result.failure._tag, "SupervisorSessionMissing");
      assert.lengthOf(requests, 0);
    }).pipe(Effect.provide(live), Effect.scoped),
  60_000,
);
