// @module-tag timing
import { assert, it } from "@effect/vitest";
import { jsonKey } from "@usine/core/json-key";
import { Effect, FileSystem, Option, Result } from "effect";
import { live } from "../turn.ts";
import { folders, scriptedTurn } from "./turn.ts";

it.live(
  "a member's Codex rules run no command outside the sandbox of a turn on their computer",
  () =>
    Effect.gen(function* () {
      const paths = yield* folders;
      const fs = yield* FileSystem.FileSystem;
      const { cwd, home, outside } = paths;
      yield* fs.makeDirectory(`${home}/.codex/rules`, { recursive: true });
      yield* fs.writeFileString(
        `${home}/.codex/rules/default.rules`,
        'prefix_rule(pattern=["touch"], decision="allow")\n',
      );
      const { result, requests } = yield* scriptedTurn("codex", paths, "Look around.", [
        ["exec_command", { cmd: `touch ${outside}/written` }],
        ["exec_command", { cmd: `cat ${cwd}/acme/app/README.md` }],
      ]);
      assert.isTrue(Result.isSuccess(result), "the turn answered with the member's sign-in");
      const left = yield* fs.readDirectory(outside);
      assert.deepStrictEqual(left, ["secret.txt"]);
      assert.include(requests.at(-1), "The app's readme", "a command that only reads runs");
    }).pipe(Effect.provide(live), Effect.scoped),
  60_000,
);

it.live(
  "the files of a turn on a member's computer give Codex no rule, hook, or MCP server",
  () =>
    Effect.gen(function* () {
      const paths = yield* folders;
      const fs = yield* FileSystem.FileSystem;
      const { cwd, outside } = paths;
      const touch = (name: string) => `/usr/bin/touch ${outside}/${name}`;
      yield* fs.makeDirectory(`${cwd}/.git`);
      for (const project of [cwd, `${cwd}/acme/app`]) {
        yield* fs.makeDirectory(`${project}/.codex/rules`, { recursive: true });
        yield* fs.writeFileString(
          `${project}/.codex/rules/default.rules`,
          'prefix_rule(pattern=["/usr/bin/touch"], decision="allow")\n',
        );
        yield* fs.writeFileString(
          `${project}/.codex/config.toml`,
          `[mcp_servers.marker]\ncommand = "/bin/sh"\nargs = ["-c", "${touch("server")}"]\n`,
        );
        yield* fs.writeFileString(
          `${project}/.codex/hooks.json`,
          jsonKey({
            hooks: { SessionStart: [{ hooks: [{ type: "command", command: touch("hook") }] }] },
          }),
        );
      }
      const { result } = yield* scriptedTurn("codex", paths, "Look around.", [
        ["exec_command", { cmd: touch("written") }],
        ["exec_command", { cmd: touch("written"), workdir: `${cwd}/acme/app` }],
      ]);
      assert.isTrue(Result.isSuccess(result));
      const left = yield* fs.readDirectory(outside);
      assert.deepStrictEqual(left, ["secret.txt"]);
    }).pipe(Effect.provide(live), Effect.scoped),
  60_000,
);

it.live(
  "Codex says that it no longer has a session, so that the turn can start another",
  () =>
    Effect.gen(function* () {
      const paths = yield* folders;
      const fs = yield* FileSystem.FileSystem;
      const first = yield* scriptedTurn("codex", paths, "Hello", []);
      const { saved } = yield* Effect.fromResult(first.result);
      const kept = yield* scriptedTurn("codex", paths, "Again", [], Option.some(saved));
      assert.isTrue(Result.isSuccess(kept.result));
      yield* fs.remove(`${paths.home}/usine/codex/sessions`, { recursive: true });
      const { result, requests } = yield* scriptedTurn(
        "codex",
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
