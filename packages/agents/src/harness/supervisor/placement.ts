import type { PermissionGrant } from "@usine/core/access";
import { type BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { type AgentSessionEvent, AgentSessionId, HarnessSession } from "@usine/core/agent/session";
import { ComputerName } from "@usine/core/computer";
import { type Attachment, StoredAttachment } from "@usine/core/conversation";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { ContainerScratchMib, MessageSizeMib, WorkerName } from "@usine/core/worker";
import { type Brand, Context, Effect, Option, Schema, type Scope, Stream } from "effect";
import type { Tool, Toolkit } from "effect/ai";
import { ExecShell, LocalProcess, type ShellContainer } from "../../child-host/child-host.ts";
import { WorkingDirectory } from "../../runtime.ts";
import { CredentialRoute } from "../capability.ts";
import type { Harnesses, UnknownHarnessError } from "../registry.ts";
import type { HostToolServices, HostToolSet } from "../tools.ts";
import { type SupervisorPlacementKind, SupervisorRolePlacement, SupervisorTools } from "./role.ts";
import type {
  SupervisorAnswer,
  SupervisorSessionMissing,
  SupervisorTurn,
  SupervisorTurnError,
} from "./turn.ts";

/**
 * A member's computer, on which its own usine process runs the session. Nothing on the
 * orchestrator can start a process there.
 */
export class LinkedComputer extends Schema.TaggedClass<
  LinkedComputer,
  Brand.Brand<"@usine/agents/harness/supervisor/LinkedComputer">
>("@usine/agents/LinkedComputer")("LinkedComputer", { name: ComputerName }) {}

/** Where one supervisor turn's session runs, with which credential route and which own tools. */
export class SupervisorSeat extends Schema.Class<
  SupervisorSeat,
  Brand.Brand<"@usine/agents/harness/supervisor/SupervisorSeat">
>("@usine/agents/SupervisorSeat")({
  /**
   * This host's processes, the exec shell of the turn's sandbox container, or the computer whose
   * usine process runs the session.
   */
  host: Schema.Union([
    LocalProcess,
    ExecShell.pipe(
      Schema.refine(
        (host): host is ExecShell & { readonly container: ShellContainer } =>
          host.container !== undefined,
        { message: "A supervisor seat's exec shell enters a container" },
      ),
    ),
    LinkedComputer,
  ]),
  /** What admission reads: the instance, or a member's computer, which limits the harness's own tools. */
  placement: SupervisorRolePlacement.pipe(
    Schema.withConstructorDefault(Effect.succeed("orchestrator" as const)),
  ),
  /** The worker name that the session's process and logs carry, and its login lock's. */
  worker: WorkerName,
  /** Maximum incoming harness protocol frame size in MiB. */
  protocolFrameMib: MessageSizeMib.pipe(
    Schema.withConstructorDefault(Effect.succeed(MessageSizeMib.make(4))),
  ),
  /**
   * The most that a harness process on this host may save under `cwd`, in MiB, or `None` for no
   * limit.
   */
  conversationSizeMib: Schema.OptionFromOptionalKey(ContainerScratchMib).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The directory that the conversation's harness process starts in. */
  cwd: WorkingDirectory,
  /** The complete environment of the harness process, with its credential wiring. */
  environment: Schema.Record(Schema.String, Schema.String),
  credential: CredentialRoute,
  tools: SupervisorTools.pipe(Schema.withConstructorDefault(Effect.succeed("read" as const))),
  /**
   * Whether the seat holds the state that an earlier turn of the conversation saved. Without it,
   * the turn starts a new harness session. The harness can still have removed the session itself,
   * which `run` then reports as `SupervisorSessionMissing`.
   */
  restored: Schema.Boolean,
}) {}

/**
 * The source of one repository that supervisor sessions read: the tree of `revision`, exported to
 * `directory` on the orchestrator, without its git history.
 */
export class SupervisorSource extends Schema.Class<
  SupervisorSource,
  Brand.Brand<"@usine/agents/harness/supervisor/SupervisorSource">
>("@usine/agents/SupervisorSource")({
  repository: RepositoryName.check(
    Schema.makeFilter(
      (repository) => repository.split("/").every((part) => part !== "." && part !== ".."),
      { message: "A source repository cannot contain a . or .. path segment" },
    ),
  ),
  revision: CommitSha,
  directory: Schema.NonEmptyString,
}) {}

/** Why the orchestrator can't run supervisor sessions, such as a host without a container runtime. */
export class SupervisorUnavailable extends Schema.TaggedError<
  SupervisorUnavailable,
  Brand.Brand<"@usine/agents/harness/supervisor/SupervisorUnavailable">
>("@usine/agents/SupervisorUnavailable")("SupervisorUnavailable", {
  message: Schema.NonEmptyString,
}) {}

export const attachmentDirectory = (cwd: string) => `${cwd}/.usine-attachments`;

const attachmentExtension = (file: Attachment) => {
  switch (file.mediaType) {
    case "image/png":
      return ".png";
    case "image/jpeg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    case "application/pdf":
      return ".pdf";
    default:
      return file.name.match(/\.[a-zA-Z0-9]{1,12}$/u)?.[0] ?? "";
  }
};

/** Only a generated ID and a simple extension can enter the workspace path. */
export const attachmentPath = (cwd: string, file: Attachment) =>
  `${attachmentDirectory(cwd)}/${file.id}${attachmentExtension(file)}`;

/** What one supervisor turn asks of its placement. */
export class SeatRequest extends Schema.Class<
  SeatRequest,
  Brand.Brand<"@usine/agents/harness/supervisor/SeatRequest">
>("@usine/agents/SeatRequest")({
  /** The usine session ID of the conversation, the same on every turn. */
  conversation: AgentSessionId,
  /** The harness that runs the turn, whose credential wiring the placement applies. */
  harness: Harness,
  /** The only model that the turn may request. */
  model: ModelId,
  /** The repositories that the session reads, each in its own directory under the seat's `cwd`. */
  sources: Schema.Array(SupervisorSource),
  attachments: Schema.Array(StoredAttachment).pipe(
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
  /** The session that the conversation's previous turn saved, if any. */
  saved: Schema.Option(HarnessSession).pipe(Schema.withConstructorDefault(Effect.succeedNone)),
}) {}

/** Runs one turn in the seat that its placement opened, as `runSupervisorTurn` does. */
export type RunSupervisorTurn = <Tools extends Record<string, Tool.Any>>(
  turn: SupervisorTurn,
  tools: Toolkit.Toolkit<Tools> | HostToolSet,
  observe: (event: AgentSessionEvent) => Effect.Effect<void>,
) => Effect.Effect<
  SupervisorAnswer,
  SupervisorTurnError | SupervisorSessionMissing | UnknownHarnessError,
  Harnesses | HostToolServices<Tools>
>;

/**
 * Where supervisor turns run, and what they can do there: on the orchestrator host, as the
 * orchestrator's user with the harness's own login and tools; in the supervisor sandbox; or on a
 * member's computer. It says which members can post turns, opens each turn's seat, runs the turn
 * there, reports whether turns can run and why not, and keeps what a turn saves. Callers never ask
 * which placement runs.
 */
export interface TurnPlacementService<Kind extends SupervisorPlacementKind | "computer"> {
  readonly kind: Kind;
  /** The harness tools that every turn keeps here. */
  readonly tools: SupervisorTools;
  /**
   * Why a member with `grants` can't post turns here, or `None` when they can. A member who can
   * post still needs `operate` on the conversation's scope.
   */
  readonly refusal: (
    grants: ReadonlyArray<PermissionGrant>,
  ) => Option.Option<SupervisorUnavailable>;
  /**
   * Why sessions can't run on this orchestrator now, or `None` when they can. Sessions are
   * unavailable until the placement's startup check passes. A failed check runs again on a
   * schedule.
   */
  readonly unavailable: Effect.Effect<Option.Option<SupervisorUnavailable>>;
  /** Waits for the first startup check to end, then returns `unavailable`. */
  readonly checked: Effect.Effect<Option.Option<SupervisorUnavailable>>;
  /**
   * Returns why sessions of `brain` can't reach their model from this placement, with the fix,
   * or `None` when they can or the placement can tell only by calling the model. Never calls the
   * model.
   */
  readonly brainUnavailable: (
    brain: BrainSpec,
  ) => Effect.Effect<Option.Option<SupervisorUnavailable>>;
  /**
   * Opens the seat of one turn, with the sources under its `cwd`. Closing the scope saves the
   * conversation's state unless `save` ran, and releases the seat.
   */
  readonly open: (
    request: SeatRequest,
  ) => Effect.Effect<SupervisorSeat, SupervisorUnavailable, Scope.Scope>;
  /**
   * Runs a turn in the seat that `open` returned, with its tools on the orchestrator. After
   * `SupervisorSessionMissing`, the turn can run once more in the seat, without a saved session.
   */
  readonly run: RunSupervisorTurn;
  /**
   * Saves the conversation's state from `seat` for the next turn. A failure keeps the state that
   * an earlier turn saved.
   */
  readonly save: (seat: SupervisorSeat) => Effect.Effect<void, SupervisorUnavailable>;
}

/** The placement of turns on the instance, whose readiness can change while usine runs. */
export interface SupervisorPlacementService extends TurnPlacementService<SupervisorPlacementKind> {
  /** Emits `unavailable` now, and again each time that sessions can run or the reason changes. */
  readonly changes: Stream.Stream<Option.Option<SupervisorUnavailable>>;
  /**
   * Returns `unavailable`. When the last startup check failed, first starts a new one, or joins the
   * one that runs, and waits up to 30 seconds for its end.
   */
  readonly recheck: Effect.Effect<Option.Option<SupervisorUnavailable>>;
}

/** A supervisor placement of any kind. */
export type AnySupervisorPlacement = TurnPlacementService<SupervisorPlacementKind | "computer">;

/**
 * Returns why turns of the supervisor that runs `brain` can't run on `placement` now: the
 * placement's reason first, then why `brain` can't reach its model there; or `None` when they
 * can.
 */
export const supervisorUnavailable = Effect.fn("SupervisorPlacement.unavailableFor")(function* (
  placement: AnySupervisorPlacement,
  brain: BrainSpec,
) {
  const unavailable = yield* placement.unavailable;
  if (Option.isSome(unavailable)) return unavailable;
  return yield* placement.brainUnavailable(brain);
});

/** A placement on which every turn fails with `reason`, and whose turns keep their read tools. */
export const refusingPlacement = (
  kind: SupervisorPlacementKind,
  reason: SupervisorUnavailable,
): SupervisorPlacementService => {
  const unavailable = Effect.succeedSome(reason);
  return {
    kind,
    tools: "read",
    refusal: () => Option.none(),
    unavailable,
    changes: Stream.fromEffect(unavailable),
    checked: unavailable,
    recheck: unavailable,
    brainUnavailable: () => Effect.succeedNone,
    open: () => Effect.fail(reason),
    run: () => Effect.die(new Error("A placement that refuses turns opens no seat")),
    save: () => Effect.fail(reason),
  };
};

/** The supervisor placement that this orchestrator chose at startup, for turns on the instance. Without one, supervisor sessions are unavailable. */
export const SupervisorPlacement = Context.Reference<SupervisorPlacementService>(
  "@usine/agents/SupervisorPlacement",
  {
    defaultValue: () =>
      refusingPlacement(
        "container",
        SupervisorUnavailable.make({
          message: "This orchestrator provides no supervisor placement",
        }),
      ),
  },
);
