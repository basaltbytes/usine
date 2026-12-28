import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { TurnId } from "@usine/core/conversation";
import { Effect, FileSystem, Option } from "effect";
import { hidingHome, homeFolders } from "../../src/computer/home.ts";

const home = "/Users/ada.lovelace";
const turn = TurnId.make("turn-1");

/** Returns `text` as a turn's failure shows it when `folders` name the home folder. */
const shown = (text: string, folders: ReadonlyArray<string> = [home]) =>
  hidingHome(folders)
    .hide({ _tag: "TurnFailed", turn, message: text, limit: Option.none() })
    .pipe(
      Effect.map((message) => (message._tag === "TurnFailed" ? message.message : message._tag)),
    );

describe("the member's home folder in a text", () => {
  // Catches a spelling of a path that still shows the account.
  it.effect("is ~ whatever is before it", () =>
    Effect.gen(function* () {
      const cases = [
        [home, "~"],
        [`${home}/.usine/computer/README.md`, "~/.usine/computer/README.md"],
        [`The notes are in ${home}.`, "The notes are in ~."],
        [`cc -I${home}/a`, "cc -I~/a"],
        [`HOME=${home} node x`, "HOME=~ node x"],
        [`file:${home}#readme`, "file:~#readme"],
        [`file://${home}#readme`, "file://~#readme"],
        [`file://localhost${home}#readme`, "file://localhost~#readme"],
        ["FILE://LOCALHOST/USERS/Ada.Lovelace/a.md", "FILE://LOCALHOST~/a.md"],
        [
          `{"profile":"${home} is a folder","error":"${home} is a folder"}`,
          '{"profile":"~ is a folder","error":"~ is a folder"}',
        ],
      ] as const;
      for (const [text, expected] of cases) {
        const actual = yield* shown(text);
        assert.strictEqual(actual, expected);
      }
    }),
  );

  // Catches a tool call that gets the path to a folder that doesn't exist.
  it.effect("stays in the name of another folder", () =>
    Effect.gen(function* () {
      for (const rest of ["2", "-old", "_2", "\u0301", ".bak", "+work", "@example.com", "~1"]) {
        const actual = yield* shown(`${home}${rest}/x`);
        assert.strictEqual(actual, `${home}${rest}/x`);
      }
    }),
  );

  // A text can't show whether a space ends the path, so the account is hidden in both cases.
  it.effect("is ~ also in the name of another folder that continues with a space", () =>
    Effect.gen(function* () {
      const actual = yield* shown(`${home} Archive/x`);
      assert.strictEqual(actual, "~ Archive/x");
    }),
  );

  // Catches the rest of a real path that stays after the shorter path of its link is replaced.
  it.effect("is ~ as a whole when the path of its link is the start of its own", () =>
    Effect.gen(function* () {
      for (const real of [`${home}-real`, `${home} (work)`]) {
        const actual = yield* shown(`${home}/a.md ${real}/b.md`, [home, real]);
        assert.strictEqual(actual, "~/a.md ~/b.md");
      }
    }),
  );

  // Catches a pattern that gives up, or skips a path, in a long output of a tool.
  it.effect("is ~ everywhere in an output of 2 MB", () =>
    Effect.gen(function* () {
      const line = (folder: string) => `${"/".repeat(64)} ${folder}/a/b/c ${home}2/x\n`;
      const count = Math.ceil(2_000_000 / line(home).length);
      const actual = yield* shown(line(home).repeat(count));
      // `strictEqual` would print both texts when it fails.
      assert.isTrue(actual === line("~").repeat(count));
    }),
  );
});

describe("the paths of the home folder", () => {
  // Harnesses report real paths, so a linked home folder would otherwise show its account.
  it.effect("include the folder that it links to", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const made = yield* fs.makeTempDirectoryScoped({ prefix: "usine-home-" });
      const root = yield* fs.realPath(made);
      yield* fs.makeDirectory(`${root}/ada`);
      yield* fs.symlink(`${root}/ada`, `${root}/link`);
      const folders = yield* homeFolders(`${root}/link/`);
      const text = yield* shown(`${root}/link/a.md ${root}/ada/b.md`, folders);
      assert.strictEqual(text, "~/a.md ~/b.md");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Catches a computer that can't start, or that hides nothing, when the folder can't be resolved.
  it.effect("still include a folder that can't be resolved", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-home-" });
      const folders = yield* homeFolders(`${root}/missing`);
      const text = yield* shown(`${root}/missing/a.md`, folders);
      assert.strictEqual(text, "~/a.md");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("are none for the root folder, so that no path changes", () =>
    Effect.gen(function* () {
      const folders = yield* homeFolders("/");
      const text = yield* shown("/etc/hosts", folders);
      assert.strictEqual(text, "/etc/hosts");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
