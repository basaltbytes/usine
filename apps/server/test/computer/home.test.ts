import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import {
  type ComputerMessage,
  encodeComputerFrame,
  type TurnMessage,
} from "@usine/api/computer/link";
import {
  type AgentSessionEvent,
  AgentSessionId,
  HarnessSession,
  HarnessSessionId,
  RoleName,
  RoleSession,
  SessionStarted,
  TextOutput,
  ToolFinished,
  ToolStarted,
} from "@usine/core/agent/session";
import { AgentName } from "@usine/core/agent";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { TurnId } from "@usine/core/conversation";
import { Effect, FileSystem, Option } from "effect";
import { hidingHome, homeFolders } from "../../src/computer/home.ts";

const home = "/Users/ada.lovelace";
const folder = `${home}/.usine/computer/usine.example.com/conversations/c1`;
const turn = TurnId.make("turn-1");
const session = RoleSession.make({
  id: AgentSessionId.make("conversation-1"),
  role: RoleName.make("supervisor"),
  agent: AgentName.make("supervisor"),
  brain: BrainSpec.make({
    harness: Harness.make("codex"),
    model: ModelId.make("gpt-6-astra"),
    effort: Effort.make("medium"),
  }),
});
const saved = HarnessSession.make({
  id: HarnessSessionId.make("thread-1"),
  cwd: folder,
  home: Option.some(`${home}/.codex`),
});
const call = { session, callId: "call-1", tool: "Read" };

/** Returns the frame that the computer sends for `message`. */
const frameOf = (message: TurnMessage) =>
  hidingHome([home])(message).pipe(
    Effect.flatMap((hidden: ComputerMessage) => encodeComputerFrame(hidden)),
  );

/** Returns `text` as a turn's failure shows it when `folders` name the home folder. */
const shown = (text: string, folders: ReadonlyArray<string> = [home]) =>
  hidingHome(folders)({ _tag: "TurnFailed", turn, message: text, limit: Option.none() }).pipe(
    Effect.map((message) => (message._tag === "TurnFailed" ? message.message : message._tag)),
  );

describe("the member's home folder in a turn's messages", () => {
  const events: ReadonlyArray<readonly [AgentSessionEvent, string]> = [
    [
      ToolStarted.make({ ...call, input: { file_path: `${folder}/README.md` } }),
      '"file_path":"~/.usine/computer/usine.example.com/conversations/c1/README.md"',
    ],
    [
      ToolFinished.make({
        ...call,
        output: { files: [`${home}/a.md`], changes: { [`${home}/b.md`]: null } },
        isError: false,
      }),
      '"files":["~/a.md"],"changes":{"~/b.md":null}',
    ],
    [TextOutput.make({ session, text: `Read ${home}/a.md.` }), '"text":"Read ~/a.md."'],
    [SessionStarted.make({ session, harnessSession: Option.some(saved) }), '"home":"~/.codex"'],
  ];
  for (const [event, expected] of events)
    it.effect(`is ~ in the frame of a ${event._tag}`, () =>
      Effect.gen(function* () {
        const frame = yield* frameOf({ _tag: "TurnEmitted", turn, event });
        assert.include(frame, expected);
        assert.notInclude(frame, "ada.lovelace");
      }),
    );

  it.effect("is ~ in the input of a tool that the instance runs", () =>
    Effect.gen(function* () {
      const frame = yield* frameOf({
        _tag: "ToolCalled",
        turn,
        call: 1,
        tool: "comment",
        input: { body: `See ${home}/a.md` },
        callId: Option.none(),
      });
      assert.include(frame, '"body":"See ~/a.md"');
    }),
  );

  // Catches an answer that names the account, and a session that can't resume in its folder.
  it.effect("is ~ in an answer, whose saved session keeps its folders", () =>
    Effect.gen(function* () {
      const answered = yield* hidingHome([home])({
        _tag: "TurnAnswered",
        turn,
        message: `Read ${home}/a.md.`,
        session: saved,
      });
      assert(answered._tag === "TurnAnswered");
      assert.strictEqual(answered.message, "Read ~/a.md.");
      assert.deepStrictEqual(answered.session, saved);
    }),
  );

  it.effect("is found wherever a path starts", () =>
    Effect.gen(function* () {
      const cases = [
        [home, "~"],
        [`It's in ${home}.`, "It's in ~."],
        [`"${home}":${home}/bin`, '"~":~/bin'],
        [`file://${home}/a.md`, "file://~/a.md"],
        [`{"text":"a\\n${home}/a.md"}`, '{"text":"a\\n~/a.md"}'],
        [`\u001B[35m\u001B[K${home}/a.md`, "\u001B[35m\u001B[K~/a.md"],
        [`cc -I${home}/include`, "cc -I~/include"],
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
        "/Users/ada.lovelace.bak/x",
        "/Users/adaXlovelace/x",
        "/mnt/backup/Users/ada.lovelace/x",
        "./Users/ada.lovelace/x",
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

  it.effect("are none for the root folder, so that no path changes", () =>
    Effect.gen(function* () {
      const folders = yield* homeFolders("/");
      const text = yield* shown("/etc/hosts", folders);
      assert.strictEqual(text, "/etc/hosts");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
