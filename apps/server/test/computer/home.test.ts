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
  it.effect("is found wherever a path starts", () =>
    Effect.gen(function* () {
      const cases = [
        [home, "~"],
        [`It's in ${home}.`, "It's in ~."],
        [`"${home}":${home}/bin`, '"~":~/bin'],
        [`file://${home}/a.md`, "file://~/a.md"],
        [`file://localhost${home}/a.md`, "file://localhost~/a.md"],
        [`file://localhost/${home}/a.md`, "file://localhost~/a.md"],
        [`sqlite:///${home}/a.db`, "sqlite:///~/a.db"],
        [`Read(/${home}/a.md)`, "Read(~/a.md)"],
        [`{"text":"a\\n${home}/a.md"}`, '{"text":"a\\n~/a.md"}'],
        [`\u001B[35m\u001B[K${home}/a.md`, "\u001B[35m\u001B[K~/a.md"],
        [`cc -I${home}/include`, "cc -I~/include"],
        [`@@ -1 +1 @@\n-${home}/a.md\n+${home}/b.md`, "@@ -1 +1 @@\n-~/a.md\n+~/b.md"],
        [`{"diff":"@@\\n-${home}/a.md"}`, '{"diff":"@@\\n-~/a.md"}'],
        [`\u001B[31m-${home}/a.md`, "\u001B[31m-~/a.md"],
        [`--${home}/a.md`, "--~/a.md"],
        [`PATH=${home}:/bin; cd ${home}&&ls <${home}>`, "PATH=~:/bin; cd ~&&ls <~>"],
        [`ada@laptop:${home}$ ls`, "ada@laptop:~$ ls"],
        [`{"text":"\\"${home}\\" ${home}\\n"}`, '{"text":"\\"~\\" ~\\n"}'],
        [`**${home}**, “${home}”… ${home}!`, "**~**, “~”… ~!"],
      ] as const;
      for (const [text, expected] of cases) {
        const actual = yield* shown(text);
        assert.strictEqual(actual, expected);
      }
    }),
  );

  it.effect("isn't found in another name or in the middle of a path", () =>
    Effect.gen(function* () {
      const others = [
        "/Users/ada.lovelace2/x",
        "/Users/ada.lovelace-old/x",
        "/Users/ada.lovelace+work/x",
        "/Users/ada.lovelace.bak/x",
        "/Users/ada.lovelace..bak/x",
        "/Users/ada.lovelace@example.com/x",
        "/Users/ada.lovelace~1/x",
        "/Users/ada.lovelace~/x",
        "/Users/ada.lovelace#1/x",
        "/Users/ada.lovelace%202/x",
        "/Users/ada.lovelace(1)/x",
        "/Users/ada.lovelace\\ 2/x",
        "/Users/adaXlovelace/x",
        "/mnt/backup/Users/ada.lovelace/x",
        "/mnt/backup//Users/ada.lovelace/x",
        "/mnt/backup-/Users/ada.lovelace/x",
        "/mnt/c++/Users/ada.lovelace/x",
        "/mnt/-/Users/ada.lovelace/x",
        "https://Users/ada.lovelace/x",
        "https://localhost/Users/ada.lovelace/x",
        "file://nas/Users/ada.lovelace/x",
        "file://localhost.example.com/Users/ada.lovelace/x",
        "./Users/ada.lovelace/x",
        "~/Users/ada.lovelace/x",
        "abc-I/Users/ada.lovelace/x",
      ];
      for (const text of others) {
        const actual = yield* shown(text);
        assert.strictEqual(actual, text);
      }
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
