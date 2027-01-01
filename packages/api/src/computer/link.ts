import { BrainRecord } from "@usine/core/agent/brain";
import {
  AgentSessionEvent,
  AgentSessionId,
  HarnessSession,
  SessionTokensUpdated,
} from "@usine/core/agent/session";
import { ComputerId, ComputerName, HarnessReports } from "@usine/core/computer";
import { ConversationId, MessageAttachments, TurnId } from "@usine/core/conversation";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { Option, Schema } from "effect";

/**
 * The version of the messages on a computer link. Each side refuses a message with a field that it
 * doesn't know, so every change of a message adds one.
 */
export const LINK_PROTOCOL = 2;

/** The path that a computer opens its link on, as a WebSocket, with its member's device token. */
export const LINK_PATH = "/api/computers/link";

/** How often each side of a link sends `Ping`. */
export const LINK_PING_MILLIS = 15_000;

/** How long a side hears nothing before it takes the link for closed. */
export const LINK_SILENCE_MILLIS = 45_000;

/** The size of the largest frame that a side reads, in bytes. A larger one closes the link. */
export const LINK_MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** How many tool calls of one turn can wait for their results at once. */
export const LINK_MAX_CALLS = 16;

/** How many bytes the frames of one turn can have, in both directions together. More fails the turn. */
export const LINK_MAX_TURN_BYTES = 256 * 1024 * 1024;

/** How many turns can run on one computer at once. The next ones wait until one ends. */
export const LINK_MAX_TURNS = 16;

/** How long a computer has to open a turn's seat, downloads included. */
export const LINK_OPEN_MINUTES = 10;

/** How many source archives one computer can download at once. */
export const LINK_MAX_DOWNLOADS = 4;

/**
 * The path of the exported source of `repository` at `revision`, a gzipped tar archive, for the
 * computer of an open turn that reads it.
 */
export const sourcePath = (computer: ComputerId, repository: RepositoryName, revision: CommitSha) =>
  `/api/computers/${computer}/sources/${repository}/${revision}`;

const Ping = Schema.TaggedStruct("Ping", {});

/**
 * The computer's first message. The computer says it again on the same link when it has a new report
 * that the instance didn't ask for, which answers no `CheckHarnesses`.
 */
export const Hello = Schema.TaggedStruct("Hello", {
  protocol: Schema.Int,
  /** The version of the computer's `@usine/server`. */
  version: Schema.NonEmptyString,
  computer: ComputerId,
  /** The computer's name on the instance, until its member renames it. */
  name: ComputerName,
  harnesses: HarnessReports,
});
export type Hello = typeof Hello.Type;

const turn = { turn: TurnId };

/** The seat of a turn is open on the computer. */
const SeatOpened = Schema.TaggedStruct("SeatOpened", {
  ...turn,
  /** The turn's working directory on the computer. */
  cwd: Schema.NonEmptyString,
  /** Whether the seat is where the conversation's saved session ran, so that it can resume. */
  restored: Schema.Boolean,
});

/**
 * The harness no longer has the session that `RunTurn` resumes, so it didn't run. The seat stays
 * open for a `RunTurn` that starts a new one.
 */
const SessionMissing = Schema.TaggedStruct("SessionMissing", turn);

/** The computer can't run the turn, such as with a harness that isn't signed in. */
const SeatRefused = Schema.TaggedStruct("SeatRefused", { ...turn, message: Schema.NonEmptyString });

/** The turn's harness reported `event`. The instance reads the turn's usage only from these. */
const TurnEmitted = Schema.TaggedStruct("TurnEmitted", { ...turn, event: AgentSessionEvent });

/** The harness called a tool, which runs on the instance. */
const ToolCalled = Schema.TaggedStruct("ToolCalled", {
  ...turn,
  /** The computer's ID of this call in the turn. */
  call: Schema.Int,
  tool: Schema.NonEmptyString,
  input: Schema.Json,
  /** The harness's ID of the call, if it gave one. */
  callId: Schema.OptionFromNullOr(Schema.String),
});

const TurnAnswered = Schema.TaggedStruct("TurnAnswered", {
  ...turn,
  message: Schema.String,
  session: HarnessSession,
});

const TurnFailed = Schema.TaggedStruct("TurnFailed", {
  ...turn,
  message: Schema.NonEmptyString,
  /** The harness's usage limit that ended the turn, and when it resets, or null. */
  limit: Schema.OptionFromNullOr(
    Schema.Struct({ resetsAt: Schema.OptionFromNullOr(Schema.DateTimeUtc) }),
  ),
});

/** What the computer says about one of its turns. */
export const TurnMessage = Schema.Union([
  SeatOpened,
  SeatRefused,
  SessionMissing,
  TurnEmitted,
  ToolCalled,
  TurnAnswered,
  TurnFailed,
]);
export type TurnMessage = typeof TurnMessage.Type;

/** The harnesses by a check that started after a `CheckHarnesses`. */
const HarnessesChecked = Schema.TaggedStruct("HarnessesChecked", { harnesses: HarnessReports });

/** A message from the computer to the instance. */
export const ComputerMessage = Schema.Union([Ping, Hello, HarnessesChecked, TurnMessage]);
export type ComputerMessage = typeof ComputerMessage.Type;

/** A tool of the instance as the harness on the computer lists it. */
export const ToolDefinition = Schema.Struct({
  name: Schema.NonEmptyString,
  /** The plugin that owns the tool, or absent for a tool of usine. */
  group: Schema.optionalKey(Schema.String),
  description: Schema.String,
  /** The JSON Schema of the parameters. */
  parameters: Schema.Record(Schema.String, Schema.Json),
});
export type ToolDefinition = typeof ToolDefinition.Type;

/** The instance accepted the link. */
const Welcome = Schema.TaggedStruct("Welcome", { name: ComputerName });

/** The two sides speak different protocol versions. The instance closes the link after this. */
export const ProtocolMismatch = Schema.TaggedStruct("ProtocolMismatch", {
  /** The side to update. */
  update: Schema.Literals(["computer", "instance"]),
  message: Schema.NonEmptyString,
});

/** The instance ended the link for good. The computer doesn't open it again by itself. */
const LinkEnded = Schema.TaggedStruct("LinkEnded", {
  /**
   * `replaced` by another process with this computer's ID, `removed` by the member, or `limit` for
   * a new computer of a member who has `MAX_COMPUTERS`.
   */
  reason: Schema.Literals(["replaced", "removed", "limit"]),
});

const CheckHarnesses = Schema.TaggedStruct("CheckHarnesses", {});

/** Opens the seat of a turn: its working directory, with the sources and the attachments. */
const OpenSeat = Schema.TaggedStruct("OpenSeat", {
  ...turn,
  conversation: ConversationId,
  session: AgentSessionId,
  brain: BrainRecord,
  /** The session that the conversation saved on this computer, or null. */
  saved: Schema.OptionFromNullOr(HarnessSession),
  sources: Schema.Array(Schema.Struct({ repository: RepositoryName, revision: CommitSha })),
  attachments: MessageAttachments,
});

/** Runs the harness in the seat that the turn opened. */
const RunTurn = Schema.TaggedStruct("RunTurn", {
  ...turn,
  prompt: Schema.NonEmptyString,
  /** Whether the harness resumes the `saved` session of `OpenSeat`, or starts a new one. */
  resume: Schema.Boolean,
  /** The usage of the earlier turns, which the turn's own reports continue. */
  usage: Schema.OptionFromNullOr(SessionTokensUpdated),
  tools: Schema.Array(ToolDefinition),
});

const ToolReturned = Schema.TaggedStruct("ToolReturned", {
  ...turn,
  call: Schema.Int,
  isError: Schema.Boolean,
  text: Schema.String,
});

/** The turn is over on the instance: the computer stops its harness and releases its seat. */
const CloseSeat = Schema.TaggedStruct("CloseSeat", turn);

/** What the instance says about one of the computer's turns. */
export const TurnRequest = Schema.Union([OpenSeat, RunTurn, ToolReturned, CloseSeat]);
export type TurnRequest = typeof TurnRequest.Type;

/** A message from the instance to the computer. */
export const InstanceMessage = Schema.Union([
  Ping,
  Welcome,
  ProtocolMismatch,
  LinkEnded,
  CheckHarnesses,
  TurnRequest,
]);
export type InstanceMessage = typeof InstanceMessage.Type;

const wire = <S extends Schema.Top>(message: S) =>
  message.pipe(Schema.toCodecJson, Schema.fromJsonString);

const ComputerFrame = wire(ComputerMessage);
const InstanceFrame = wire(InstanceMessage);
const strict = { onExcessProperty: "error" } as const;

/** Encodes a computer's message as the text of a WebSocket frame. */
export const encodeComputerFrame = Schema.encodeEffect(ComputerFrame);
/** Reads a computer's frame, and refuses one with a field that this version doesn't know. */
export const decodeComputerFrame = Schema.decodeEffect(ComputerFrame, strict);
/** Encodes an instance's message as the text of a WebSocket frame. */
export const encodeInstanceFrame = Schema.encodeEffect(InstanceFrame);
/** Reads an instance's frame, and refuses one with a field that this version doesn't know. */
export const decodeInstanceFrame = Schema.decodeEffect(InstanceFrame, strict);

const Opening = Schema.fromJsonString(Schema.TaggedStruct("Hello", { protocol: Schema.Int }));
const decodeOpening = Schema.decodeOption(Opening);

/**
 * Returns the mismatch to answer the first frame of a link with, or `None` for a `Hello` of this
 * protocol. It reads only the version, since the rest of another version's `Hello` can differ.
 */
export const protocolMismatch = (frame: string): Option.Option<typeof ProtocolMismatch.Type> =>
  Option.match(decodeOpening(frame), {
    onNone: () =>
      Option.some(
        ProtocolMismatch.make({
          update: "computer",
          message: "The link didn't start with a protocol version. Update usine on the computer.",
        }),
      ),
    onSome: ({ protocol }) => {
      if (protocol === LINK_PROTOCOL) return Option.none();
      const update = protocol < LINK_PROTOCOL ? "computer" : "instance";
      return Option.some(
        ProtocolMismatch.make({
          update,
          message: `The computer speaks link protocol ${protocol} and the instance ${LINK_PROTOCOL}. Update usine on the ${update}.`,
        }),
      );
    },
  });
