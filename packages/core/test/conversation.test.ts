import { assert, it } from "@effect/vitest";
import { DateTime, Effect, Option, Schema } from "effect";
import { Base64 } from "effect/encoding";
import {
  administratorPermissions,
  GitHubUserId,
  InstanceScope,
  PermissionGrant,
  ProjectScope,
} from "../src/access.ts";
import { AgentName } from "../src/agent/agent.ts";
import { BrainSpec, Harness, ModelId } from "../src/agent/brain.ts";
import {
  AgentSessionId,
  HarnessSession,
  HarnessSessionId,
  RoleName,
  RoleSession,
  SessionTokensUpdated,
  TokenCount,
} from "../src/agent/session.ts";
import {
  AttachmentId,
  AttachmentUpload,
  bodyText,
  cancelTurn,
  ConversationId,
  defaultFormat,
  failTurn,
  isAttachedMessage,
  isAttachmentImage,
  makeAttachedMessage,
  Message,
  MemberPost,
  MessageBody,
  MessageSequence,
  posted,
  restartTurn,
  resumePoint,
  startTurn,
  StoredAttachment,
  succeedTurn,
  Turn,
  turnGrants,
  PostedWithSession,
  TurnError,
  TurnId,
  TurnMember,
} from "../src/conversation.ts";
import { OperatorLogin } from "../src/operator.ts";
import { ProjectId } from "../src/project.ts";

const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 17, 9, minute));
const usage = (tokens: number) =>
  Option.some(
    SessionTokensUpdated.make({
      session: RoleSession.make({
        id: AgentSessionId.make("conversation"),
        role: RoleName.make("supervisor"),
        agent: AgentName.make("supervisor"),
        brain: BrainSpec.make({
          harness: Harness.make("pi"),
          model: ModelId.make("openai/gpt-5.6-luna"),
          effort: "low",
        }),
      }),
      totalTokens: TokenCount.make(tokens),
    }),
  );
const post = (turn: string, sequence: number) =>
  MemberPost.make({
    conversation: ConversationId.make("conversation"),
    turn: TurnId.make(turn),
    member: TurnMember.make({ id: GitHubUserId.make(1), login: OperatorLogin.make("ada") }),
    credential: PostedWithSession.make({}),
    format: defaultFormat,
    body: MessageBody.make("hello"),
    reply: defaultFormat,
    at: at(sequence),
  });
const running = (turn: string, sequence: number) =>
  startTurn(posted(post(turn, sequence), MessageSequence.make(sequence)).turn, at(sequence));

it.effect(
  "distinguishes an event message from a manual post by the same member after storage",
  () =>
    Effect.gen(function* () {
      const manual = post("manual", 1);
      const event = MemberPost.make({ ...post("event", 2), automatic: true });
      const codec = Schema.toCodecJson(Message);
      for (const [input, sequence] of [
        [manual, 1],
        [event, 2],
      ] as const) {
        const { message } = posted(input, MessageSequence.make(sequence));
        const stored = yield* Schema.encodeEffect(codec)(message);
        const restored = yield* Schema.decodeEffect(codec)(stored);
        assert(restored.role === "member");
        assert.strictEqual(restored.automatic, input.automatic);
      }
    }),
);

const screenshot = {
  id: AttachmentId.make("c5661e11-1014-44cb-ae71-f4d550e16fd7"),
  name: "screen.png",
  mediaType: "image/png",
  size: 1024,
};
const log = {
  id: AttachmentId.make("eb6a77dd-3390-404b-9128-d65e67493f40"),
  name: "build.log",
  mediaType: "text/plain",
  size: 3,
};

it.effect("decodes the file metadata and bytes from uploads and stored attachments", () =>
  Effect.gen(function* () {
    const data = "b2sK";
    const bytes = new TextEncoder().encode("ok\n");
    const upload = yield* Schema.decodeEffect(AttachmentUpload)({
      name: log.name,
      mediaType: log.mediaType,
      data,
    });
    assert.deepStrictEqual(upload, { name: log.name, mediaType: log.mediaType, data: bytes });
    const stored = yield* Schema.decodeEffect(StoredAttachment)({ reference: log, data });
    assert.deepStrictEqual(stored, { reference: log, data: bytes });
  }),
);

it("accepts eight distinct files and rejects a ninth even when all are small", () => {
  const attachments = Array.from({ length: 9 }, (_, index) => ({
    ...log,
    id: `eb6a77dd-3390-404b-9128-d65e67493f4${index}`,
  }));
  assert.isTrue(isAttachedMessage({ text: "", attachments: attachments.slice(0, 8) }));
  assert.isFalse(isAttachedMessage({ text: "", attachments }));
});

it("limits a single upload to 2 MiB of decoded data", () => {
  const upload = (bytes: number) =>
    Schema.decodeOption(AttachmentUpload)({
      name: log.name,
      mediaType: log.mediaType,
      data: Base64.encode(new Uint8Array(bytes)),
    });
  assert.isTrue(Option.isSome(upload(2 * 1024 * 1024)));
  assert.isTrue(Option.isNone(upload(2 * 1024 * 1024 + 1)));
});

it.effect("accepts files totaling exactly 2 MiB and rejects one extra byte across files", () =>
  Effect.gen(function* () {
    const file = { ...screenshot, size: 2 * 1024 * 1024 - log.size };
    const accepted = yield* makeAttachedMessage("Read", [file, log]);
    assert.deepStrictEqual(accepted, { text: "Read", attachments: [file, log] });
    const refused = yield* makeAttachedMessage("Read", [file, { ...log, size: log.size + 1 }]).pipe(
      Effect.flip,
    );
    assert.strictEqual(refused._tag, "SchemaError");
  }),
);

it("rejects malformed or repeated attachment IDs even when the file names differ", () => {
  assert.isFalse(isAttachedMessage({ text: "", attachments: [{ ...log, id: "bad-id" }] }));
  assert.isFalse(
    isAttachedMessage({ text: "", attachments: [screenshot, { ...log, id: screenshot.id }] }),
  );
});

it("recognizes supported image formats and treats SVG and PDF as files", () => {
  for (const type of ["image/png", "image/jpeg", "image/webp", "image/gif"]) {
    assert.isTrue(isAttachmentImage(type), type);
  }
  assert.isFalse(isAttachmentImage("image/svg+xml"));
  assert.isFalse(isAttachmentImage("application/pdf"));
});

it.effect("uses the caption or, for files alone, the file names in message order", () =>
  Effect.gen(function* () {
    const attachments = [screenshot, log];
    const captioned = yield* bodyText(
      MessageBody.make({ text: "Why did this fail?", attachments }),
    );
    const filesOnly = yield* bodyText(MessageBody.make({ text: "", attachments }));
    assert.strictEqual(captioned, "Why did this fail?");
    assert.strictEqual(filesOnly, "screen.png, build.log");
    const blank = yield* bodyText(MessageBody.make({ text: "  ", attachments }));
    assert.strictEqual(blank, "screen.png, build.log");
  }),
);

it.effect("preserves plain text and serializes other structured messages as JSON", () =>
  Effect.gen(function* () {
    const plain = yield* bodyText(MessageBody.make("hello"));
    const structured = yield* bodyText(MessageBody.make({ text: "hello" }));
    assert.strictEqual(plain, "hello");
    assert.strictEqual(structured, '{"text":"hello"}');
  }),
);

it("resumes from the last saved session with the usage of the last ended turn", () => {
  const first = HarnessSession.make({
    id: HarnessSessionId.make("first-conversation"),
    cwd: "/first",
  });
  const turns = [
    succeedTurn(running("t1", 1), at(2), first, usage(10)),
    failTurn(running("t2", 3), at(4), TurnError.make({ message: "The model refused" }), usage(25)),
    running("t3", 5),
  ];
  assert.deepStrictEqual(resumePoint(turns), { session: Option.some(first), usage: usage(25) });
  assert.deepStrictEqual(resumePoint([]), { session: Option.none(), usage: Option.none() });
});

it.effect("keeps the record of a new harness session through its end and storage", () =>
  Effect.gen(function* () {
    const codec = Schema.toCodecJson(Turn);
    const started = running("t1", 1);
    const failure = TurnError.make({ message: "The harness did not start" });
    for (const [turn, restarted] of [
      [restartTurn(started, "starting"), "starting"],
      [restartTurn(started, "replayed"), "replayed"],
      [restartTurn(started, "omitted"), "omitted"],
      // A turn stored before turns had the record.
      [started, undefined],
    ] as const)
      for (const next of [
        turn,
        failTurn(turn, at(2), failure, usage(10)),
        cancelTurn(turn, at(2), OperatorLogin.make("ada"), usage(10)),
      ]) {
        const stored = yield* Schema.encodeEffect(codec)(next);
        const restored = yield* Schema.decodeEffect(codec)(stored);
        assert.strictEqual(restored.restarted, restarted);
        assert.deepStrictEqual(restored, next);
      }
  }),
);

it.effect("refuses the record of a new harness session on a turn that never started", () =>
  Effect.gen(function* () {
    const codec = Schema.toCodecJson(Turn);
    const { turn: queued } = posted(post("t1", 1), MessageSequence.make(1));
    const canceled = cancelTurn(queued, at(2), OperatorLogin.make("ada"), Option.none());
    for (const turn of [queued, canceled]) {
      assert.throws(() => Turn.make({ ...turn, restarted: "starting" }));
      const stored = yield* Schema.encodeEffect(codec)(turn).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json))),
      );
      const refused = yield* Schema.decodeEffect(codec)({
        ...stored,
        restarted: "starting",
      }).pipe(Effect.flip);
      assert.include(refused.message, "A turn that never started");
    }
  }),
);

it.effect("refuses a succeeded turn whose new harness session was never confirmed", () =>
  Effect.gen(function* () {
    const codec = Schema.toCodecJson(Turn);
    const session = HarnessSession.make({ id: HarnessSessionId.make("saved"), cwd: "/saved" });
    const started = running("t1", 1);
    assert.throws(() =>
      succeedTurn(restartTurn(started, "starting"), at(2), session, Option.none()),
    );
    for (const turn of [
      started,
      restartTurn(started, "replayed"),
      restartTurn(started, "omitted"),
    ]) {
      const succeeded = succeedTurn(turn, at(2), session, usage(10));
      const stored = yield* Schema.encodeEffect(codec)(succeeded).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json))),
      );
      const restored = yield* Schema.decodeEffect(codec)(stored);
      assert.deepStrictEqual(restored, succeeded);
      const refused = yield* Schema.decodeEffect(codec)({
        ...stored,
        restarted: "starting",
      }).pipe(Effect.flip);
      assert.include(refused.message, "A turn that succeeded");
    }
  }),
);

it("gives a turn only read on its scope, and nothing without read", () => {
  const alpha = ProjectScope.make({ project: ProjectId.make("alpha") });
  const beta = ProjectScope.make({ project: ProjectId.make("beta") });
  const granted = (permission: "read" | "operate", scope: ProjectScope) =>
    PermissionGrant.make({ permission, scope });
  const read = (scope: ProjectScope | InstanceScope) => [
    PermissionGrant.make({ permission: "read", scope }),
  ];
  assert.deepStrictEqual(turnGrants(alpha, administratorPermissions), read(alpha));
  assert.deepStrictEqual(
    turnGrants(alpha, [granted("read", alpha), granted("operate", alpha), granted("read", beta)]),
    read(alpha),
  );
  assert.deepStrictEqual(turnGrants(alpha, [granted("read", beta)]), []);
  assert.deepStrictEqual(
    turnGrants(InstanceScope.make(), administratorPermissions),
    read(InstanceScope.make()),
  );
});

it.effect("decodes an answer stored before answers kept their sources, with none", () =>
  Effect.gen(function* () {
    const stored = yield* Schema.decodeEffect(Schema.toCodecJson(Message))({
      conversation: "conversation",
      sequence: 2,
      turn: "t1",
      format: "markdown",
      body: "Nothing needs you.",
      createdAt: "2026-11-17T09:02:00.000Z",
      role: "supervisor",
    });
    assert(stored.role === "supervisor");
    assert.deepStrictEqual(stored.sources, []);
  }),
);
