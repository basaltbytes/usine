import { posting, type QueuedMessage } from "./posting.ts";
import { dispatchEvents } from "./events/dispatch.ts";
import type { Harnesses } from "@usine/agents/harness/registry";
import {
  SeatRequest,
  SupervisorPlacement,
  SupervisorTurn,
  type SupervisorUnavailable,
  supervisorUnavailable,
} from "@usine/agents/supervisor";
import { type AccessScope, permits, RequestPermissions } from "@usine/core/access";
import {
  AgentSessionId,
  type AgentSessionEvent,
  SessionTokensUpdated,
} from "@usine/core/agent/session";
import { ChangeBus } from "@usine/core/changes";
import {
  bodyText,
  cancelTurn,
  Conversation,
  ConversationId,
  type EndedTurn,
  type EventSequence,
  failTurn,
  Interrupted,
  isOpen,
  isQueued,
  isRunning,
  MessageBody,
  MessageSequence,
  type QueuedTurn,
  Reply,
  restartTurn,
  resumePoint,
  type RunningTurn,
  type SessionRestart,
  startTurn,
  succeedTurn,
  type Turn,
  TurnError,
  type TurnEvent,
  type TurnFailure,
  TurnId,
  TurnSource,
} from "@usine/core/conversation";
import type { OperatorLogin } from "@usine/core/operator";
import type { RepositoryName } from "@usine/core/repository";
import {
  Array as Arr,
  type Brand,
  Cause,
  Clock,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
  Ref,
  Schema,
  Stream,
  SynchronizedRef,
} from "effect";
import { CurrentInstance } from "../current-instance/current-instance.ts";
import { visibleRepository } from "../operator/access.ts";
import { TurnAccess } from "./access.ts";
import { type TurnInput, turnPrompt } from "./context.ts";
import { earlierMessages, earlierPart } from "./earlier.ts";
import { Conversations, SupervisorSourceTrees } from "./service.ts";
import { Permissions } from "./permissions/permissions.ts";
import { ConversationStore, type ConversationStoreError, type TurnConflict } from "./store.ts";
import {
  type ConversationRecord,
  lastActivity,
  ReadMarker,
  SupervisorReady,
  SupervisorSetupRequired,
  type SupervisorStatus,
  TurnNotFound,
} from "./model.ts";

export {
  InvalidAttachment,
  SupervisorNotReady,
  SupervisorReady,
  SupervisorSetupRequired,
  SupervisorStatus,
  TurnNotFound,
  UnknownProject,
} from "./model.ts";

export {
  Conversations,
  type ConversationRequest,
  type MessageRequest,
  type Poster,
  type SupervisorPlacementFacts,
} from "./service.ts";

/** Why a running turn ended without an answer, with the usage it reported. */
class TurnStopped extends Schema.TaggedError<
  TurnStopped,
  Brand.Brand<"@usine/orchestrator/conversation/conversations/TurnStopped">
>("@usine/orchestrator/TurnStopped")("TurnStopped", {
  failure: TurnError,
  usage: Schema.Option(SessionTokensUpdated),
}) {}

/** The running turn of a conversation's worker. */
interface Active {
  readonly turn: TurnId;
  readonly cancel: Deferred.Deferred<OperatorLogin>;
  /** The turn once its end is stored. */
  readonly ended: Deferred.Deferred<Turn>;
}

interface Worker {
  /** Whether a message arrived after the worker last looked for a queued turn. */
  readonly pending: boolean;
  readonly active: Option.Option<Active>;
}

/** How many events a page of the restart scan reads. */
const EVENT_PAGE = 500;

const notConfigured = "No supervisor is configured. Set settings.supervisor.";

/** The failure that a member reads for a turn whose run died. */
const died = "The supervisor stopped on an unexpected error. The orchestrator log has the cause.";

/**
 * The name, such as a tag, and the message of the first failure or defect of `cause`, and the
 * whole cause, as strings: a log line prints them in full, where it prints a nested cause as
 * `[Object]`.
 */
const causeFields = <E>(cause: Cause.Cause<E>) => {
  const [first] = Cause.prettyErrors(cause);
  return {
    error: first?.name ?? "Empty",
    message: first?.message ?? "",
    cause: Cause.pretty(cause),
  };
};

const isUsage = (event: AgentSessionEvent): event is SessionTokensUpdated =>
  event._tag === "SessionTokensUpdated";

/** The last usage that the stored events of `turn` reported. */
const storedUsage = Effect.fn("Conversations.storedUsage")(function* (
  store: ConversationStore["Service"],
  turn: Turn,
) {
  let after: EventSequence | 0 = 0;
  let usage = Option.none<SessionTokensUpdated>();
  while (true) {
    const page: ReadonlyArray<TurnEvent> = yield* store.events(
      turn.conversation,
      after,
      EVENT_PAGE,
    );
    const own = page.flatMap(({ turn: id, event }) => (id === turn.id ? [event] : []));
    usage = Option.orElse(Arr.findLast(own, isUsage), () => usage);
    const last = page.at(-1);
    if (last === undefined || page.length < EVENT_PAGE) return usage;
    after = last.sequence;
  }
});

/**
 * Runs members' conversations with the supervisor. At startup, a turn that was running ends as
 * `failed` with the interrupted marker, and queued turns run. A turn whose run dies ends as
 * `failed`, and the conversation's next queued turn runs.
 */
export const conversationsLayer = Layer.effect(
  Conversations,
  Effect.gen(function* () {
    const store = yield* ConversationStore;
    const permissions = yield* Permissions;
    const access = yield* TurnAccess;
    const placement = yield* SupervisorPlacement;
    const sources = yield* SupervisorSourceTrees;
    const instances = yield* CurrentInstance;
    const bus = yield* ChangeBus;
    const harnesses = yield* Effect.context<Harnesses>();
    const scope = yield* Effect.scope;
    const workers = yield* SynchronizedRef.make(new Map<ConversationId, Worker>());

    const notify = (conversation: Conversation) =>
      bus.publish([
        { audience: conversation.scope, target: { kind: "conversation", id: conversation.id } },
      ]);
    const now = Effect.map(Clock.currentTimeMillis, (millis) => DateTime.makeUnsafe(millis));
    const settings = Effect.map(instances.get, ({ config }) => config.settings);

    const status = Effect.gen(function* () {
      const { supervisor: configured } = yield* settings;
      if (Option.isNone(configured)) return SupervisorSetupRequired.make({ reason: notConfigured });
      const unavailable = yield* supervisorUnavailable(placement, configured.value);
      return Option.match(unavailable, {
        onNone: (): SupervisorStatus => SupervisorReady.make({}),
        onSome: ({ message }) => SupervisorSetupRequired.make({ reason: message }),
      });
    }).pipe(Effect.withSpan("Conversations.status"));

    // The status changes without a configuration revision when the startup check ends.
    yield* Effect.gen(function* () {
      const checked = yield* placement.checked;
      const current = yield* status;
      yield* bus.publish([
        { audience: { _tag: "Readers" }, target: { kind: "configuration", id: "instance" } },
      ]);
      yield* Effect.logInfo("The supervisor's startup check ended; published its status", {
        check: Option.isNone(checked) ? "passed" : "failed",
        state: current._tag === "SupervisorReady" ? "ready" : "setup-required",
        reason: current._tag === "SupervisorReady" ? null : current.reason,
      });
    }).pipe(Effect.withSpan("Conversations.publishCheckedStatus"), Effect.forkScoped);
    const { readable, requireOn, start, post, postEvent, upload, attachment, filesFor } =
      yield* posting(store, instances, status);
    /** The repositories in `scope` that `grants` can read, whose source the turn mounts. */
    const repositoriesFor = (scope: AccessScope, grants: Parameters<typeof permits>[0]) =>
      Effect.map(instances.get, (instance): ReadonlyArray<RepositoryName> => {
        const inScope =
          scope._tag === "Project"
            ? (instance.config.projects.find(({ id }) => id === scope.project)?.repositories ?? [])
            : instance.config.repos.map(({ name }) => name);
        return inScope.filter((repository) => visibleRepository(instance, grants, repository));
      });

    /**
     * Runs `running` on the instance's supervisor placement with the member's access and passes each
     * session event to `observe`. A turn that starts a new harness session after earlier messages
     * sends them again: it runs `recordRestart` before the session opens, and again once the harness
     * reports the session. Returns the answer and the source that the turn read. Interrupting it
     * stops the session and releases its seat.
     */
    const execute = (
      record: ConversationRecord,
      running: RunningTurn,
      recordRestart: (
        restarted: SessionRestart,
      ) => Effect.Effect<void, ConversationStoreError | TurnConflict>,
      observe: (event: AgentSessionEvent) => Effect.Effect<void>,
    ) =>
      Effect.gen(function* () {
        const { conversation } = record;
        const stopped = (message: string) =>
          TurnStopped.make({ failure: TurnError.make({ message }), usage: Option.none() });
        const unavailable = ({ message }: SupervisorUnavailable) => stopped(message);
        const { supervisor: configured, supervisorPersona } = yield* settings;
        if (Option.isNone(configured)) return yield* stopped(notConfigured);
        const supervisorBrain = configured.value;
        const message = record.messages.find(({ sequence }) => sequence === running.message);
        if (message === undefined)
          return yield* Effect.die(new Error(`Turn ${running.id} has no stored message`));
        const input: TurnInput =
          message.role === "usine"
            ? {
                _tag: "Outcomes",
                requests: yield* permissions
                  .answeredOf(message.reports)
                  .pipe(
                    Effect.mapError(() =>
                      stopped("usine couldn't read the outcomes of the permission requests."),
                    ),
                  ),
              }
            : { _tag: "Message", text: yield* bodyText(message.body) };
        const member = yield* access
          .open(running.member, running.credential, conversation.scope, {
            outcomes: input._tag === "Outcomes" ? input.requests : [],
            call: (call, toolCall) => permissions.gate(conversation, running, call, toolCall),
          })
          .pipe(Effect.mapError(({ message }) => stopped(message)));
        if (!permits(member.posterGrants, "operate", conversation.scope))
          return yield* stopped(
            `${running.member.login} can no longer operate on ${conversation.scope._tag === "Project" ? `project ${conversation.scope.project}` : "the instance"}, so the turn didn't run.`,
          );
        const refused = placement.refusal(member.posterGrants);
        if (Option.isSome(refused)) {
          yield* Effect.logWarning(
            "Supervisor turn refused: the placement doesn't admit its member",
            {
              conversation: conversation.id,
              turn: running.id,
              placement: placement.kind,
            },
          );
          return yield* stopped(refused.value.message);
        }
        const attachments =
          message.role === "member"
            ? yield* filesFor(conversation.id, message.body).pipe(
                Effect.mapError((error) =>
                  stopped(
                    error._tag === "InvalidAttachment"
                      ? error.message
                      : `Could not ${error.operation}.`,
                  ),
                ),
              )
            : [];
        const repositories = yield* repositoriesFor(conversation.scope, member.grants);
        const trees = yield* sources.prepare(repositories).pipe(Effect.mapError(unavailable));
        const resume = resumePoint(
          record.turns.filter(({ message: sequence }) => sequence < running.message),
        );
        const seat = yield* placement
          .open(
            SeatRequest.make({
              conversation: AgentSessionId.make(conversation.id),
              harness: supervisorBrain.harness,
              model: supervisorBrain.model,
              sources: trees,
              attachments,
              saved: resume.session,
            }),
          )
          .pipe(Effect.mapError(unavailable));
        const current = yield* turnPrompt({
          persona: supervisorPersona,
          member: running.member,
          grants: member.grants,
          at: running.state.startedAt,
          conversation,
          repositories,
          needsYou: member.needsYou,
          needsTotal: member.needsTotal,
          reply: running.reply,
          input,
        });
        if (Option.isSome(resume.session) && !seat.restored)
          yield* Effect.logWarning(
            "Starting a new supervisor session: the conversation has no saved state",
            { conversation: conversation.id, turn: running.id },
          );
        const saved = seat.restored ? resume.session : Option.none();
        const earlier = Option.isSome(saved) ? [] : earlierMessages(record, running);
        const replay = yield* earlierPart(earlier);
        const storeRestart = (restarted: SessionRestart) =>
          recordRestart(restarted).pipe(
            Effect.tapError((error) =>
              Effect.logError("The turn's new session could not be recorded", {
                conversation: conversation.id,
                turn: running.id,
                restarted,
                error: error._tag,
              }),
            ),
          );
        if (Option.isSome(replay)) {
          const { sent, leftOut } = replay.value;
          yield* Effect.annotateCurrentSpan({ earlierSent: sent, earlierLeftOut: leftOut });
          yield* Effect.logInfo("Starting a new supervisor session with the earlier messages", {
            conversation: conversation.id,
            turn: running.id,
            sent,
            leftOut,
          });
          yield* storeRestart("starting").pipe(
            Effect.mapError(() => stopped("usine couldn't record the turn's new session.")),
          );
        }
        /** Records the new session when the harness reports it, then passes the event on. */
        const observeRestart = Option.match(replay, {
          onNone: () => observe,
          onSome:
            ({ sent }) =>
            (event: AgentSessionEvent) =>
              event._tag === "SessionStarted"
                ? storeRestart(sent === 0 ? "omitted" : "replayed").pipe(
                    // The write that ends the turn stores the record again.
                    Effect.ignore,
                    Effect.andThen(observe(event)),
                  )
                : observe(event),
        });
        const reply = yield* member
          .run(
            SupervisorTurn.make({
              session: AgentSessionId.make(conversation.id),
              brain: supervisorBrain,
              seat,
              saved,
              usage: resume.usage,
              message: Option.match(replay, {
                onNone: () => current,
                onSome: ({ text }) => `${text}\n\n${current}`,
              }),
              attachments,
            }),
            observeRestart,
          )
          .pipe(
            Effect.provide(harnesses),
            Effect.mapError((error) =>
              TurnStopped.make({
                failure: TurnError.make({ message: error.message }),
                usage: error._tag === "SupervisorTurnError" ? error.usage : Option.none(),
              }),
            ),
          );
        // The next turn reopens this turn's session only if its state was saved.
        yield* placement
          .save(seat)
          .pipe(
            Effect.mapError(({ message }) =>
              TurnStopped.make({ failure: TurnError.make({ message }), usage: reply.usage }),
            ),
          );
        return {
          reply,
          sources: trees.map(({ repository, revision }) =>
            TurnSource.make({ repository, revision }),
          ),
        };
      }).pipe(Effect.scoped);

    const ended = Effect.fn("Conversations.ended")(function* (
      conversation: Conversation,
      running: RunningTurn,
      next: EndedTurn,
    ) {
      yield* store.transition(running, next);
      yield* notify(conversation);
      return next;
    });
    const fail = (
      conversation: Conversation,
      running: RunningTurn,
      failure: TurnFailure,
      usage: Option.Option<SessionTokensUpdated>,
    ) =>
      Effect.gen(function* () {
        yield* Effect.logWarning("Supervisor turn failed", {
          conversation: running.conversation,
          turn: running.id,
          failure: failure._tag,
          reason: failure._tag === "TurnError" ? failure.message : "The orchestrator stopped",
        });
        const at = yield* now;
        return yield* ended(conversation, running, failTurn(running, at, failure, usage));
      });

    /**
     * Runs `queued` to its end and stores the end. Its session events are stored as they arrive,
     * and a cancel or a failure keeps them.
     */
    const runTurn = Effect.fn("Conversations.runTurn")(function* (
      record: ConversationRecord,
      queued: QueuedTurn,
      active: Active,
    ) {
      const { conversation } = record;
      yield* Effect.annotateCurrentSpan({ conversation: conversation.id, turn: queued.id });
      const startedAt = yield* now;
      const started = startTurn(queued, startedAt);
      yield* store.transition(queued, started);
      yield* notify(conversation);
      yield* Effect.logInfo("Supervisor turn started", {
        conversation: conversation.id,
        turn: queued.id,
        member: queued.member.login,
      });
      const seen = yield* Ref.make(Option.none<SessionTokensUpdated>());
      const events = yield* Queue.unbounded<AgentSessionEvent, Cause.Done>();
      const persister = yield* Stream.fromQueue(events).pipe(
        Stream.runForEachArray((batch) =>
          store.append(started, batch).pipe(Effect.andThen(notify(conversation))),
        ),
        Effect.forkScoped,
      );
      const observe = (event: AgentSessionEvent) =>
        Queue.offer(events, event).pipe(
          Effect.andThen(isUsage(event) ? Ref.set(seen, Option.some(event)) : Effect.void),
        );
      const latest = yield* Ref.make(started);
      // `latest` changes before the store does, so a cancel or a failure during the write still
      // ends the turn with the record. The change notice of the session's first event, which is
      // stored after the confirmed record, announces both.
      const recordRestart = (restarted: SessionRestart) =>
        Ref.updateAndGet(latest, (turn) => restartTurn(turn, restarted)).pipe(
          Effect.flatMap((turn) => store.transition(started, turn)),
        );
      const outcome = yield* execute(record, started, recordRestart, observe).pipe(
        // A defect ends this turn as failed, and the worker goes on with the next queued turn.
        Effect.catchDefect((defect) => {
          const { error, ...fields } = causeFields(Cause.die(defect));
          return Effect.logError("Supervisor turn died", {
            conversation: conversation.id,
            turn: started.id,
            defect: error,
            ...fields,
          }).pipe(
            Effect.andThen(
              Effect.fail(
                TurnStopped.make({
                  failure: TurnError.make({ message: died }),
                  usage: Option.none(),
                }),
              ),
            ),
          );
        }),
        Effect.result,
        Effect.map((result) => ({ _tag: "Ended" as const, result })),
        Effect.raceFirst(
          Deferred.await(active.cancel).pipe(
            Effect.map((by) => ({ _tag: "Canceled" as const, by })),
          ),
        ),
      );
      yield* Queue.end(events);
      const stored = yield* Fiber.join(persister).pipe(Effect.result);
      const usage = yield* Ref.get(seen);
      const running = yield* Ref.get(latest);
      if (stored._tag === "Failure") {
        yield* Effect.logError("Supervisor turn events could not be stored", {
          conversation: conversation.id,
          turn: running.id,
          operation: stored.failure.operation,
        });
        return yield* fail(
          conversation,
          running,
          TurnError.make({ message: "usine couldn't store the turn's events." }),
          usage,
        );
      }
      if (outcome._tag === "Canceled") {
        yield* Effect.logInfo("Supervisor turn canceled", {
          conversation: conversation.id,
          turn: running.id,
          by: outcome.by,
        });
        const at = yield* now;
        return yield* ended(conversation, running, cancelTurn(running, at, outcome.by, usage));
      }
      if (outcome.result._tag === "Failure") {
        const { failure, usage: reported } = outcome.result.failure;
        return yield* fail(
          conversation,
          running,
          failure,
          Option.orElse(reported, () => usage),
        );
      }
      const { reply, sources } = outcome.result.success;
      const body = Schema.decodeOption(MessageBody)(reply.message);
      if (Option.isNone(body))
        return yield* fail(
          conversation,
          running,
          TurnError.make({ message: "The supervisor returned an empty answer." }),
          reply.usage,
        );
      const at = yield* now;
      const succeeded = succeedTurn(running, at, reply.saved, reply.usage);
      yield* store.answer(running, succeeded, Reply.make({ body: body.value, at, sources }));
      yield* notify(conversation);
      yield* Effect.logInfo("Supervisor turn answered", {
        conversation: conversation.id,
        turn: running.id,
        events: reply.events.length,
      });
      return succeeded;
    }, Effect.scoped);

    /** Runs the conversation's queued turns in message order until none is left. */
    const drain = Effect.fn("Conversations.drain")(function* (id: ConversationId) {
      while (true) {
        const record = yield* store.get(id);
        const next = Option.flatMap(record, ({ turns }) =>
          Option.fromUndefinedOr(turns.find(isQueued)),
        );
        if (Option.isNone(record) || Option.isNone(next)) {
          const again = yield* SynchronizedRef.modify(workers, (all) => {
            const copy = new Map(all);
            if (all.get(id)?.pending === true) {
              copy.set(id, { pending: false, active: Option.none() });
              return [true, copy];
            }
            copy.delete(id);
            return [false, copy];
          });
          if (again) continue;
          return;
        }
        const active: Active = {
          turn: next.value.id,
          cancel: yield* Deferred.make<OperatorLogin>(),
          ended: yield* Deferred.make<Turn>(),
        };
        yield* SynchronizedRef.update(workers, (all) =>
          new Map(all).set(id, { pending: false, active: Option.some(active) }),
        );
        const end = yield* runTurn(record.value, next.value, active);
        yield* Deferred.succeed(active.ended, end);
        // A member can answer the turn's requests while it runs; its end then queues the report.
        yield* permissions.followUp(end).pipe(
          Effect.catchTags({
            ConversationStoreError: ({ operation }) =>
              Effect.logError("Follow-up turn not queued; the next start retries", { operation }),
            PermissionStoreError: ({ operation }) =>
              Effect.logError("Follow-up turn not queued; the next start retries", { operation }),
            ConversationNotFound: () => Effect.void,
          }),
        );
        yield* SynchronizedRef.update(workers, (all) =>
          new Map(all).set(id, { pending: all.get(id)?.pending ?? false, active: Option.none() }),
        );
      }
    });

    /** Starts the conversation's worker, or tells its running worker to look again. */
    const wake = (id: ConversationId) =>
      SynchronizedRef.updateEffect(workers, (all) => {
        const worker = all.get(id);
        if (worker !== undefined)
          return Effect.succeed(new Map(all).set(id, { ...worker, pending: true }));
        return drain(id).pipe(
          Effect.onError((cause) =>
            Effect.andThen(
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.logError("Conversation worker stopped", {
                    conversation: id,
                    ...causeFields(cause),
                  }),
              SynchronizedRef.update(workers, (current) => {
                const copy = new Map(current);
                copy.delete(id);
                return copy;
              }),
            ),
          ),
          Effect.forkIn(scope),
          Effect.as(new Map(all).set(id, { pending: false, active: Option.none() })),
        );
      });

    const recover = Effect.gen(function* () {
      const interrupted = (yield* store.open).filter(isRunning);
      for (const turn of interrupted) {
        const usage = yield* storedUsage(store, turn);
        const at = yield* now;
        yield* store.transition(turn, failTurn(turn, at, Interrupted.make({}), usage));
        yield* Effect.logWarning("Supervisor turn interrupted by a restart", {
          conversation: turn.conversation,
          turn: turn.id,
        });
      }
      // Before reading the queued turns, so that the follow-ups that a stop left out run too.
      yield* permissions.recover;
      const open = yield* store.open;
      const waiting = new Set(open.map(({ conversation }) => conversation));
      for (const conversation of waiting) yield* wake(conversation);
      yield* Effect.logInfo("Conversations recovered", {
        interrupted: interrupted.length,
        conversations: waiting.size,
      });
    }).pipe(
      Effect.catchTags({
        ConversationStoreError: ({ operation }) =>
          Effect.logError("Conversations not recovered; the next start retries", { operation }),
        TurnConflict: ({ turn }) =>
          Effect.logError("Conversations not recovered: a turn changed during recovery", {
            turn,
          }),
      }),
      Effect.withSpan("Conversations.recover"),
    );
    yield* recover;
    const announce = Effect.fn("Conversations.announce")(function* ({
      conversation,
      turn,
      member,
      queuedBehind,
      rules,
    }: QueuedMessage) {
      yield* Effect.annotateCurrentSpan({ conversation: conversation.id, turn });
      yield* notify(conversation);
      yield* Effect.logInfo("Queued supervisor message", {
        conversation: conversation.id,
        turn,
        member,
        queuedBehind,
        ...(rules.length === 0 ? { source: "member" } : { source: "rule", rule: rules[0], rules }),
        anchored: Option.isSome(conversation.anchor),
      });
      yield* wake(conversation.id);
    });
    yield* dispatchEvents(instances, status, postEvent, announce);

    const cancelRunning = Effect.fn("Conversations.cancelRunning")(function* (
      id: ConversationId,
      turnId: TurnId,
      by: OperatorLogin,
    ) {
      const worker = (yield* SynchronizedRef.get(workers)).get(id);
      const active = Option.filter(
        Option.flatMap(Option.fromUndefinedOr(worker), ({ active }) => active),
        ({ turn }) => turn === turnId,
      );
      if (Option.isSome(active)) {
        yield* Deferred.succeed(active.value.cancel, by);
        return yield* Deferred.await(active.value.ended);
      }
      const current = yield* readable(id);
      const latest = current.turns.find(({ id: candidate }) => candidate === turnId);
      if (latest === undefined || isOpen(latest))
        return yield* Effect.die(new Error(`Turn ${turnId} is open, but no worker runs it`));
      return latest;
    });

    return Conversations.of({
      status,
      placement: Effect.gen(function* () {
        const grants = yield* RequestPermissions;
        return {
          kind: placement.kind,
          tools: placement.tools,
          refusal: Option.map(placement.refusal(grants), ({ message }) => message),
        };
      }).pipe(Effect.withSpan("Conversations.placement")),
      list: Effect.fn("Conversations.list")(function* (key, reader) {
        const grants = yield* RequestPermissions;
        const all = yield* store.list(key, reader);
        return all
          .filter(({ conversation }) => permits(grants, "read", conversation.scope))
          .map((summary) => ({ summary, at: DateTime.toEpochMillis(lastActivity(summary)) }))
          .sort((left, right) => right.at - left.at)
          .map(({ summary }) => summary);
      }),
      unreadCount: Effect.fn("Conversations.unreadCount")(function* (member) {
        yield* Effect.annotateCurrentSpan({ member });
        const grants = yield* RequestPermissions;
        return yield* store.unreadCount(member, (scope) => permits(grants, "read", scope));
      }),
      markRead: Effect.fn("Conversations.markRead")(function* (id, through, member) {
        yield* Effect.annotateCurrentSpan({ conversation: id, through });
        const record = yield* readable(id);
        const last = record.messages.at(-1)?.sequence ?? through;
        const at = yield* now;
        return yield* store.markRead(
          ReadMarker.make({
            conversation: id,
            member,
            through: MessageSequence.make(Math.min(through, last)),
            at,
          }),
        );
      }),
      archive: Effect.fn("Conversations.archive")(function* (id, member) {
        yield* Effect.annotateCurrentSpan({ conversation: id, member });
        yield* readable(id);
        const at = yield* now;
        return yield* store.archive(id, member, at);
      }),
      unarchive: Effect.fn("Conversations.unarchive")(function* (id, member) {
        yield* Effect.annotateCurrentSpan({ conversation: id, member });
        yield* readable(id);
        yield* store.unarchive(id, member);
      }),
      upload,
      attachment,
      start: (request, poster) =>
        start(request, poster).pipe(
          Effect.tap(announce),
          Effect.map(({ value }) => value),
        ),
      read: Effect.fn("Conversations.read")(function* (id) {
        yield* Effect.annotateCurrentSpan({ conversation: id });
        return yield* readable(id);
      }),
      events: Effect.fn("Conversations.events")(function* (id, after, limit) {
        yield* Effect.annotateCurrentSpan({ conversation: id, after });
        yield* readable(id);
        return yield* store.events(id, after, limit);
      }),
      post: (id, message, poster) =>
        post(id, message, poster).pipe(
          Effect.tap(announce),
          Effect.map(({ value }) => value),
        ),
      cancel: Effect.fn("Conversations.cancel")(function* (id, turnId, by) {
        yield* Effect.annotateCurrentSpan({ conversation: id, turn: turnId });
        const record = yield* readable(id);
        yield* requireOn("operate", record.conversation);
        const turn = record.turns.find(({ id: candidate }) => candidate === turnId);
        if (turn === undefined) return yield* TurnNotFound.make({ conversation: id, turn: turnId });
        if (!isQueued(turn)) return isRunning(turn) ? yield* cancelRunning(id, turnId, by) : turn;
        const at = yield* now;
        const canceled = cancelTurn(turn, at, by, Option.none());
        // The worker can start the turn between the read and this write.
        const stored = yield* store.transition(turn, canceled).pipe(
          Effect.as(true),
          Effect.catchTag("TurnConflict", () => Effect.succeed(false)),
        );
        if (!stored) return yield* cancelRunning(id, turnId, by);
        yield* notify(record.conversation);
        yield* Effect.logInfo("Queued supervisor turn canceled", {
          conversation: id,
          turn: turnId,
          by,
        });
        return canceled;
      }),
      answer: Effect.fn("Conversations.answer")(function* (id, request, answer, by) {
        return yield* permissions.answer(id, request, answer, by, wake);
      }),
    });
  }),
);
