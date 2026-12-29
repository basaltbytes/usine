import { Effort } from "../src/agent/brain.ts";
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
  ComputerId,
  ComputerName,
  ComputerPlace,
  instancePlace,
  RanOn,
  SignInLabel,
} from "../src/computer.ts";
import {
  AttachmentId,
  AttachmentUpload,
  MAX_ATTACHMENT_BYTES,
  MessageAttachments,
  awaitComputer,
  bodyText,
  Canceled,
  cancelTurn,
  Conversation,
  ConversationId,
  ConversationTitle,
  defaultFormat,
  failTurn,
  isAttachedMessage,
  isAttachmentImage,
  isOpen,
  isPending,
  isQueued,
  isWaiting,
  LimitReached,
  makeAttachedMessage,
  Message,
  MemberPost,
  MessageBody,
  MessageSequence,
  moveToInstance,
  placed,
  posted,
  canReplace,
  keepCancel,
  requestCancel,
  requeueTurn,
  restartTurn,
  resumePoint,
  signInTurn,
  startTurn,
  StoredAttachment,
  succeedTurn,
  turnGrants,
  PostedWithSession,
  Turn,
  TurnError,
  TurnFailure,
  TurnId,
  TurnMember,
  TurnState,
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
          effort: Effort.make("low"),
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
const queued = (turn: string, sequence: number) =>
  posted(post(turn, sequence), MessageSequence.make(sequence)).turn;
const running = (turn: string, sequence: number) =>
  startTurn(
    queued(turn, sequence),
    at(sequence),
    RanOn.make({
      place: "instance",
      computer: Option.none(),
      member: OperatorLogin.make("ada"),
      signIn: Option.none(),
    }),
  );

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

it("takes no file or those of one message as a turn's files", () => {
  const accepts = Schema.is(MessageAttachments);
  const files = Array.from({ length: 9 }, (_, index) => ({
    ...log,
    id: AttachmentId.make(`eb6a77dd-3390-404b-9128-d65e67493f4${index}`),
  }));
  assert.isTrue(accepts([]));
  assert.isTrue(accepts(files.slice(0, 8)));
  assert.isFalse(accepts(files));
  assert.isFalse(accepts([log, log]), "a repeated file");
  const large = files.slice(0, 2).map((file) => ({ ...file, size: MAX_ATTACHMENT_BYTES }));
  assert.isFalse(accepts(large), "more bytes than a message can have");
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
  const next = running("t4", 6);
  assert.deepStrictEqual(resumePoint(turns, next), {
    session: Option.some(first),
    usage: usage(25),
  });
  assert.deepStrictEqual(resumePoint([], next), { session: Option.none(), usage: Option.none() });
});

const laptop = ComputerPlace.make({
  computer: ComputerId.make("laptop"),
  name: ComputerName.make("ada-laptop"),
  member: GitHubUserId.make(1),
  brain: BrainSpec.make({
    harness: Harness.make("claude"),
    model: ModelId.make("claude-sonnet-5-5"),
    effort: Effort.make("low"),
  }),
});

it("opens a new session after a change of place, also when an earlier turn saved one there", () => {
  const onLaptop = HarnessSession.make({
    id: HarnessSessionId.make("on-laptop"),
    cwd: "/laptop",
    computer: Option.some(laptop.computer),
  });
  const onInstance = HarnessSession.make({
    id: HarnessSessionId.make("on-instance"),
    cwd: "/instance",
  });
  const first = Turn.make({
    ...succeedTurn(running("t1", 1), at(2), onLaptop, usage(10)),
    place: laptop,
  });
  const second = succeedTurn(running("t2", 3), at(4), onInstance, usage(20));
  const { member } = first;
  assert.deepStrictEqual(
    resumePoint([first], { member, place: laptop }).session,
    Option.some(onLaptop),
  );
  assert.deepStrictEqual(
    resumePoint([first], { member, place: instancePlace }).session,
    Option.none(),
  );
  assert.deepStrictEqual(
    resumePoint([first, second], { member, place: laptop }).session,
    Option.none(),
  );
  const desktop = ComputerPlace.make({ ...laptop, computer: ComputerId.make("desktop") });
  assert.deepStrictEqual(
    resumePoint([first], { member, place: desktop }).session,
    Option.none(),
    "another computer of the same member",
  );
  // Codex can't reopen a session of Claude Code.
  const codex = BrainSpec.make({ ...laptop.brain, harness: Harness.make("codex") });
  assert.deepStrictEqual(
    resumePoint([first], { member, place: ComputerPlace.make({ ...laptop, brain: codex }) })
      .session,
    Option.none(),
  );
  // Another member's computer can have the same ID.
  const grace = TurnMember.make({ id: GitHubUserId.make(2), login: OperatorLogin.make("grace") });
  assert.deepStrictEqual(
    resumePoint([first], { member: grace, place: laptop }).session,
    Option.none(),
  );
});

it("runs a turn on a computer only for the member it belongs to, and never an event's turn", () => {
  const sequence = MessageSequence.make(1);
  const own = post("own", 1);
  const other = MemberPost.make({
    ...post("other", 1),
    member: TurnMember.make({ id: GitHubUserId.make(2), login: OperatorLogin.make("grace") }),
  });
  const event = MemberPost.make({ ...own, automatic: true });
  assert.deepStrictEqual(posted(own, sequence, laptop).turn.place, laptop);
  assert.deepStrictEqual(posted(other, sequence, laptop).turn.place, instancePlace);
  assert.deepStrictEqual(posted(event, sequence, laptop).turn.place, instancePlace);
});

it("holds the queue with a waiting turn until it moves to the instance or ends", () => {
  const first = Turn.make({ ...queued("t1", 1), place: laptop });
  assert(isQueued(first));
  const waiting = awaitComputer(
    first,
    { computer: laptop.computer, name: laptop.name, full: false },
    at(2),
  );
  const moved = moveToInstance(waiting);
  const canceled = cancelTurn(waiting, at(3), OperatorLogin.make("ada"), Option.none());
  const states = [first, waiting, moved, running("t2", 4), canceled].map((turn) => [
    turn.state._tag,
    turn.place._tag,
    isWaiting(turn),
    isPending(turn),
    isOpen(turn),
  ]);
  assert.deepStrictEqual(states, [
    ["Queued", "Computer", false, true, true],
    ["Waiting", "Computer", true, true, true],
    ["Queued", "Instance", false, true, true],
    ["Running", "Instance", false, false, true],
    ["Canceled", "Computer", false, false, false],
  ]);
  assert.deepStrictEqual([moved.id, moved.message], [first.id, first.message]);
});

it("runs a turn that stops cut again however often they do, also after a wait for a computer", () => {
  const computer = { computer: ComputerId.make("laptop"), name: ComputerName.make("Laptop") };
  let turn = restartTurn(running("t1", 1), "replayed");
  const { ranOn } = turn;
  assert(Option.isSome(ranOn), "a running turn has its place");
  // More cuts than the six rolling restarts of a long investigation.
  for (let cut = 1; cut <= 12; cut += 1) {
    const again = requeueTurn(turn);
    assert.strictEqual(again.state.cuts, cut);
    assert.isUndefined(again.restarted, "the cut session's record goes with it");
    const full = awaitComputer(again, { ...computer, full: true }, at(2));
    const moved = moveToInstance(awaitComputer(full, { ...computer, full: false }, at(3)));
    turn = startTurn(moved, at(4), ranOn.value);
  }
});

it.effect("stores the member who canceled a running turn first, until the turn ends", () =>
  Effect.gen(function* () {
    const [ada, grace] = [OperatorLogin.make("ada"), OperatorLogin.make("grace")];
    const canceling = requestCancel(requestCancel(running("t1", 1), ada), grace);
    const codec = Schema.toCodecJson(TurnState);
    const stored = yield* Schema.encodeEffect(codec)(canceling.state);
    const read = yield* Schema.decodeEffect(codec)(stored);
    assert.deepStrictEqual(read, canceling.state);
    assert.strictEqual(canceling.state.canceledBy, ada);
    assert.deepStrictEqual(canceling.state.startedAt, running("t1", 1).state.startedAt);
    const replayed = restartTurn(running("t1", 1), "replayed");
    const kept = keepCancel(canceling, replayed);
    assert(kept.state._tag === "Running");
    assert.deepStrictEqual([kept.state.canceledBy, kept.restarted], [ada, "replayed"]);
    assert.deepStrictEqual(keepCancel(running("t1", 1), replayed), replayed);
    const failure = TurnError.make({ message: "The model is gone" });
    const failed = failTurn(replayed, at(4), failure, usage(10));
    assert.deepStrictEqual(
      keepCancel(canceling, failed),
      cancelTurn(replayed, at(4), ada, usage(10)),
      "a late end becomes the canceled one",
    );
    assert.deepStrictEqual(keepCancel(replayed, failed), failed);
  }),
);

it("cancels a turn whose answer arrives after the cancel request, and saves no session", () => {
  const ada = OperatorLogin.make("ada");
  const session = HarnessSession.make({ id: HarnessSessionId.make("answered"), cwd: "/work" });
  const answered = succeedTurn(running("t1", 1), at(4), session, usage(10));
  const kept = keepCancel(requestCancel(running("t1", 1), ada), answered);
  assert.deepStrictEqual(
    kept.state,
    Canceled.make({ startedAt: Option.some(at(1)), endedAt: at(4), by: ada, usage: usage(10) }),
  );
  assert.deepStrictEqual(resumePoint([kept], running("t2", 5)).session, Option.none());
});

it("keeps the member, time, and usage of a canceled end when another member asked first", () => {
  const [ada, grace] = [OperatorLogin.make("ada"), OperatorLogin.make("grace")];
  const canceled = cancelTurn(running("t1", 1), at(4), grace, usage(10));
  const kept = keepCancel(requestCancel(running("t1", 1), ada), canceled);
  assert.deepStrictEqual(kept, canceled);
});

it("replaces a turn only from the state and the run that the writer read", () => {
  const ada = OperatorLogin.make("ada");
  const first = running("t1", 1);
  const again = requeueTurn(first);
  const ranOn = Option.getOrThrow(first.ranOn);
  const second = startTurn(again, at(1), ranOn);
  const end = cancelTurn(first, at(2), ada, Option.none());
  const canceling = requestCancel(first, ada);
  assert.deepStrictEqual(
    [
      canReplace(queued("t1", 1), queued("t1", 1), first),
      canReplace(first, first, again),
      canReplace(second, second, requeueTurn(second)),
      canReplace(canceling, first, end),
    ],
    [true, true, true, true],
  );
  assert.isFalse(canReplace(first, queued("t1", 1), first), "the turn already started");
  assert.isFalse(canReplace(end, first, again), "the ended turn would run again");
  assert.isFalse(canReplace(second, first, end), "the turn runs again");
  assert.isFalse(canReplace(canceling, first, again), "the canceled run would start again");
});

it("starts a queued turn without a cancellation", () => {
  const started = running("t1", 1);
  assert.deepStrictEqual(keepCancel(queued("t1", 1), started), started);
});

it("keeps a conversation's place until a post sets another one", () => {
  const conversation = Conversation.make({
    id: ConversationId.make("conversation"),
    title: ConversationTitle.make("Checks"),
    scope: InstanceScope.make(),
    anchor: Option.none(),
    createdBy: OperatorLogin.make("ada"),
    createdAt: at(0),
    place: laptop,
  });
  const move = MemberPost.make({ ...post("t2", 2), place: Option.some(instancePlace) });
  assert.deepStrictEqual(placed(conversation, post("t1", 1)), conversation);
  assert.deepStrictEqual(
    placed(conversation, move),
    Conversation.make({ ...conversation, place: instancePlace }),
  );
});

it.effect("stores what a turn waits for, where it ran, and the limit that ended it", () =>
  Effect.gen(function* () {
    const encodeState = Schema.encodeEffect(Schema.toCodecJson(TurnState));
    const waiting = awaitComputer(
      queued("t1", 1),
      { computer: laptop.computer, name: laptop.name, full: false },
      at(2),
    );
    const started = startTurn(
      waiting,
      at(3),
      RanOn.make({
        place: "computer",
        computer: Option.some(laptop.name),
        member: OperatorLogin.make("ada"),
        signIn: Option.none(),
      }),
    );
    const signedIn = signInTurn(started, SignInLabel.make("Claude Max"));
    const limit = LimitReached.make({
      message: "You've hit your session limit",
      resetsAt: Option.some(at(30)),
    });
    const limited = failTurn(signedIn, at(4), limit, usage(10));
    const waitingState = yield* encodeState(waiting.state);
    assert.deepStrictEqual(waitingState, {
      _tag: "Waiting",
      computer: "laptop",
      name: "ada-laptop",
      since: "2026-11-17T09:02:00.000Z",
      full: false,
    });
    const full = awaitComputer(
      waiting,
      { computer: laptop.computer, name: laptop.name, full: true },
      at(9),
    );
    const fullState = yield* encodeState(full.state);
    assert.deepStrictEqual(fullState, {
      _tag: "Waiting",
      computer: "laptop",
      name: "ada-laptop",
      since: "2026-11-17T09:02:00.000Z",
      full: true,
    });
    const ranOnCodec = RanOn.pipe(Schema.Option, Schema.toCodecJson);
    const ranOn = yield* Schema.encodeEffect(ranOnCodec)(limited.ranOn);
    assert.deepStrictEqual(ranOn, {
      _tag: "Some",
      value: {
        place: "computer",
        computer: "ada-laptop",
        member: "ada",
        signIn: "Claude Max",
      },
    });
    const failure = yield* Schema.encodeEffect(Schema.toCodecJson(TurnFailure))(
      limited.state.failure,
    );
    assert.deepStrictEqual(failure, {
      _tag: "LimitReached",
      message: "You've hit your session limit",
      resetsAt: "2026-11-17T09:30:00.000Z",
    });
  }),
);

it.effect("reads a conversation stored before places as one on the instance", () =>
  Effect.gen(function* () {
    const stored = yield* Schema.decodeEffect(Schema.toCodecJson(Conversation))({
      id: "c1",
      title: "Old",
      scope: { _tag: "Instance" },
      anchor: null,
      createdBy: "ada",
      createdAt: "2026-11-17T09:00:00.000Z",
    });
    assert.deepStrictEqual(stored.place, instancePlace);
  }),
);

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
    const first = queued("t1", 1);
    assert(isQueued(first));
    const { computer, name } = laptop;
    const waiting = awaitComputer(first, { computer, name, full: false }, at(2));
    const canceled = cancelTurn(first, at(2), OperatorLogin.make("ada"), Option.none());
    for (const turn of [first, waiting, canceled]) {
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
