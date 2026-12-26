import { posting, type QueuedMessage } from "./posting.ts";
import { dispatchEvents } from "./events/dispatch.ts";
import type { Harnesses } from "@usine/agents/harness/registry";
import {
  SeatRequest,
  SupervisorPlacement,
  SupervisorTurn,
  SupervisorUnavailable,
  supervisorUnavailable,
} from "@usine/agents/supervisor";
import { type AccessScope, permits, RequestPermissions } from "@usine/core/access";
import type { RanOn } from "@usine/core/computer";
import {
  AgentSessionId,
  type AgentSessionEvent,
  SessionTokensUpdated,
} from "@usine/core/agent/session";
import { ChangeBus } from "@usine/core/changes";
import {
  awaitComputer,
  bodyText,
  cancelTurn,
  Conversation,
  ConversationId,
  type EndedTurn,
  failTurn,
  isPending,
  isRunning,
  isWaiting,
  LimitReached,
  MessageBody,
  MessageSequence,
  moveToInstance,
  type PendingTurn,
  Reply,
  restartTurn,
  type ResumePoint,
  resumePoint,
  type RunningTurn,
  type SessionRestart,
  startTurn,
  succeedTurn,
  type Turn,
  TurnError,
  TurnFailure,
  TurnId,
  TurnSource,
} from "@usine/core/conversation";
import type { OperatorLogin } from "@usine/core/operator";
import type { RepositoryName } from "@usine/core/repository";
import {
  Cause,
  Clock,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Function,
  Layer,
  Option,
  Queue,
  Ref,
  Schedule,
  Schema,
  Stream,
  SynchronizedRef,
} from "effect";
import { Computers, type Vacancy } from "../computers/computers.ts";
import { CurrentInstance } from "../current-instance/current-instance.ts";
import { visibleRepository } from "../operator/access.ts";
import { TurnAccess } from "./access.ts";
import { type TurnInput, turnPrompt } from "./context.ts";
import { earlierMessages, earlierPart } from "./earlier.ts";
import { Conversations, SupervisorSourceTrees } from "./service.ts";
import { Permissions } from "./permissions/permissions.ts";
import type { PermissionStoreError } from "./permissions/store.ts";
import { TurnStopped } from "./turn-stopped.ts";
import { resolvePlaces, type TurnPlacement } from "./places.ts";
import { ConversationStore, type ConversationStoreError, type TurnConflict } from "./store.ts";
import { causeFields } from "./cause-fields.ts";
import { isUsage, ranAt, spentBefore } from "./usage.ts";
import { SupervisorHandover } from "./handover.ts";
import { cancelLeftTurn, cancelRun, recoverTurns } from "./recovery.ts";
import { type Active, activeOn, without, type Worker } from "./workers.ts";
import {
  type ConversationRecord,
  lastActivity,
  ReadMarker,
  SupervisorNotReady,
  SupervisorReady,
  SupervisorSetupRequired,
  type SupervisorStatus,
  TurnNotFound,
  TurnNotWaiting,
} from "./model.ts";

export {
  ComputerAccessDenied,
  InvalidAttachment,
  SupervisorNotReady,
  SupervisorReady,
  SupervisorSetupRequired,
  SupervisorStatus,
  TurnNotFound,
  TurnNotWaiting,
  UnknownProject,
} from "./model.ts";

export {
  Conversations,
  type ConversationRequest,
  type MessageRequest,
  type Poster,
  type SupervisorPlacementFacts,
} from "./service.ts";
export type { PlaceRequest } from "./places.ts";
export { SupervisorHandover } from "./handover.ts";

/** How many session events of a turn wait to be stored before its harness waits too. */
const UNSTORED_EVENTS = 64;

const notConfigured = "No supervisor is configured. Set settings.supervisor.";

/** The failure that a member reads for a turn whose run died. */
const died = "The supervisor stopped on an unexpected error. The orchestrator log has the cause.";

/** Why the poster of `turn` can't have it run any more. */
const lostAccess = ({ member }: Turn, { scope }: Conversation) =>
  `${member.login} can no longer operate on ${scope._tag === "Project" ? `project ${scope.project}` : "the instance"}`;

/**
 * Runs members' conversations with the supervisor. Once `SupervisorHandover` releases the start, a
 * turn that a stop cut runs again from its message, in the same conversation, and then the queued
 * turns run. A turn whose run dies ends as `failed`, and the conversation's next queued turn runs.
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
    const handover = yield* SupervisorHandover;
    const recovered = yield* Deferred.make<void>();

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

    /** Tells readers that the status changed, which it does without a configuration revision. */
    const publishStatus = Effect.fn("Conversations.publishStatus")(function* () {
      const current = yield* status;
      yield* bus.publish([
        { audience: { _tag: "Readers" }, target: { kind: "configuration", id: "instance" } },
      ]);
      yield* Effect.logInfo("The supervisor's readiness changed; published its status", {
        state: current._tag === "SupervisorReady" ? "ready" : "setup-required",
        reason: current._tag === "SupervisorReady" ? null : current.reason,
      });
    });
    yield* placement.changes.pipe(Stream.runForEach(publishStatus), Effect.forkScoped);
    const configured = Effect.flatMap(settings, ({ supervisor }) =>
      Option.match(supervisor, {
        onNone: () => SupervisorUnavailable.make({ message: notConfigured }),
        onSome: Effect.succeed,
      }),
    );
    const places = yield* resolvePlaces(configured, status, access);
    // Before the first turn can wait, so that no vacancy falls between the two.
    const vacancies = yield* (yield* Computers).vacancies;
    const { readable, requireOn, start, post, postEvent, upload, attachment, filesFor } =
      yield* posting(store, instances, places);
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
     * Runs `running` at its placement with the member's access and passes each session event to
     * `observe`. A turn that starts a new harness session after earlier messages, such as when the
     * harness no longer has the saved one, sends them again: it runs `recordRestart` before the
     * session opens, and again once the harness reports the session.
     * Returns the answer and the source that the turn read. Interrupting it stops the session and
     * releases its seat.
     */
    const execute = (
      record: ConversationRecord,
      running: RunningTurn,
      { placement, brain }: TurnPlacement,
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
        const { supervisorPersona } = yield* settings;
        const supervisorBrain = yield* brain.pipe(Effect.mapError(unavailable));
        const message = record.messages.find(({ sequence }) => sequence === running.message);
        if (message === undefined)
          return yield* Effect.die(new Error(`Turn ${running.id} has no stored message`));
        const unread = <A>(read: Effect.Effect<A, PermissionStoreError>) =>
          Effect.mapError(read, () =>
            stopped("usine couldn't read the outcomes of the permission requests."),
          );
        const input: TurnInput =
          message.role === "usine"
            ? {
                _tag: "Outcomes",
                requests: yield* permissions.answeredOf(message.reports).pipe(unread),
              }
            : { _tag: "Message", text: yield* bodyText(message.body) };
        const member = yield* access
          .open(running.member, running.credential, conversation.scope, {
            outcomes: input._tag === "Outcomes" ? input.requests : [],
            call: (call, toolCall) => permissions.gate(conversation, running, call, toolCall),
          })
          .pipe(Effect.mapError(({ message }) => stopped(message)));
        if (!permits(member.posterGrants, "operate", conversation.scope))
          return yield* stopped(`${lostAccess(running, conversation)}, so the turn didn't run.`);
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
          running,
        );
        const spent = yield* spentBefore(store, running, resume.usage).pipe(
          Effect.mapError(({ operation }) => stopped(`usine could not ${operation}.`)),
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
        const again = yield* Effect.transposeOption(
          Option.map(Option.fromUndefinedOr(running.state.cuts), () =>
            permissions.requestsOf(running.id).pipe(unread),
          ),
        );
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
          again,
        });
        if (Option.isSome(resume.session) && !seat.restored)
          yield* Effect.logWarning(
            "Starting a new supervisor session: the conversation has no saved state",
            { conversation: conversation.id, turn: running.id },
          );
        const saved = seat.restored ? resume.session : Option.none();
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
        /** Runs the turn in its seat with `text`, in the session `reopened` or a new one. */
        const runIn = (reopened: ResumePoint["session"], text: string, observed: typeof observe) =>
          member
            .run(
              placement.run,
              SupervisorTurn.make({
                session: AgentSessionId.make(conversation.id),
                brain: supervisorBrain,
                seat,
                saved: reopened,
                usage: spent,
                message: text,
                attachments,
              }),
              observed,
            )
            .pipe(Effect.provide(harnesses));
        /** Runs the turn in a new session, which gets the earlier messages first. */
        const runAnew = Effect.gen(function* () {
          const replay = yield* earlierPart(earlierMessages(record, running));
          if (Option.isNone(replay)) return yield* runIn(Option.none(), current, observe);
          const { sent, leftOut, text } = replay.value;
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
          return yield* runIn(Option.none(), `${text}\n\n${current}`, (event) =>
            event._tag === "SessionStarted"
              ? storeRestart(sent === 0 ? "omitted" : "replayed").pipe(
                  // The write that ends the turn stores the record again.
                  Effect.ignore,
                  Effect.andThen(observe(event)),
                )
              : observe(event),
          );
        });
        const ran = Option.isNone(saved)
          ? runAnew
          : runIn(saved, current, observe).pipe(
              // The harness removed the session, as Claude Code does with old ones.
              Effect.catchTag("SupervisorSessionMissing", () => runAnew),
            );
        const reply = yield* ran.pipe(
          Effect.catchTags({
            SupervisorSessionMissing: ({ message }) => stopped(message),
            UnknownHarnessError: ({ message }) => stopped(message),
            SupervisorTurnError: ({ message, reason, usage }) =>
              TurnStopped.make({
                failure:
                  reason._tag === "AgentCapacityError"
                    ? LimitReached.make({ message, resetsAt: reason.resetsAt })
                    : TurnError.make({ message }),
                usage,
              }),
          }),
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

    /** Stores `to` in place of `from`. Returns whether `from` was still the stored turn. */
    const transitioned = (from: PendingTurn, to: Parameters<typeof store.transition>[1]) =>
      store.transition(from, to).pipe(
        Effect.as(true),
        Effect.catchTag("TurnConflict", () => Effect.succeed(false)),
      );
    /** Stores with `write` that `running` ended as `next`, and returns the stored end. */
    const ended = Effect.fn("Conversations.ended")(function* (
      conversation: Conversation,
      running: RunningTurn,
      next: EndedTurn,
      write: ReturnType<typeof store.transition> = store.transition(running, next),
    ) {
      const stored = yield* write;
      yield* notify(conversation);
      if (stored.state._tag === "Canceled" && next.state._tag !== "Canceled")
        yield* Effect.logInfo("The supervisor turn ended after its cancellation; it is canceled", {
          conversation: conversation.id,
          turn: next.id,
          by: stored.state.by,
          end: next.state._tag,
        });
      return stored;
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
          reason: failure._tag === "Interrupted" ? "The orchestrator stopped" : failure.message,
        });
        const at = yield* now;
        return yield* ended(conversation, running, failTurn(running, at, failure, usage));
      });

    /**
     * Stores `pending` as running at `ranOn`, or returns `None` when a member canceled or moved it
     * first.
     */
    const begin = Effect.fn("Conversations.begin")(function* (
      { conversation }: ConversationRecord,
      pending: PendingTurn,
      ranOn: RanOn,
    ) {
      const startedAt = yield* now;
      const running = startTurn(pending, startedAt, ranOn);
      const stored = yield* transitioned(pending, running);
      if (!stored) return Option.none<RunningTurn>();
      yield* notify(conversation);
      yield* Effect.logInfo("Supervisor turn started", {
        conversation: conversation.id,
        turn: pending.id,
        member: pending.member.login,
        place: ranOn.place,
        computer: Option.getOrNull(ranOn.computer),
      });
      return Option.some(running);
    });

    /**
     * Runs `started` to its end and stores the end. Its session events are stored as they arrive,
     * and a cancel or a failure keeps them.
     */
    const runTurn = Effect.fn("Conversations.runTurn")(function* (
      record: ConversationRecord,
      started: RunningTurn,
      place: TurnPlacement,
      active: Active,
    ) {
      const { conversation } = record;
      yield* Effect.annotateCurrentSpan({ conversation: conversation.id, turn: started.id });
      const stamped = ranAt(place.ranOn);
      const seen = yield* Ref.make(Option.none<SessionTokensUpdated>());
      const events = yield* Queue.bounded<AgentSessionEvent, Cause.Done>(UNSTORED_EVENTS);
      const storedEvents = yield* Ref.make(0);
      const persister = yield* Stream.fromQueue(events).pipe(
        Stream.runForEachArray((batch) =>
          store
            .append(started, batch)
            .pipe(
              Effect.andThen(notify(conversation)),
              Effect.andThen(Ref.update(storedEvents, (count) => count + batch.length)),
            ),
        ),
        // The turn goes on to its end, and fails there, when its events can't be stored.
        Effect.ensuring(Queue.shutdown(events)),
        Effect.forkScoped,
      );
      const observe = (event: AgentSessionEvent) => {
        if (!isUsage(event)) return Effect.asVoid(Queue.offer(events, event));
        const usage = stamped(event);
        return Queue.offer(events, usage).pipe(Effect.andThen(Ref.set(seen, Option.some(usage))));
      };
      const latest = yield* Ref.make(started);
      // `latest` changes before the store does, so a cancel or a failure during the write still
      // ends the turn with the record. The change notice of the session's first event, which is
      // stored after the confirmed record, announces both.
      const recordRestart = (restarted: SessionRestart) =>
        Ref.updateAndGet(latest, (turn) => restartTurn(turn, restarted)).pipe(
          Effect.flatMap((turn) => store.transition(started, turn)),
        );
      const outcome = yield* execute(record, started, place, recordRestart, observe).pipe(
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
      // A turn that reported no usage carries on the usage of an earlier turn, which ran elsewhere.
      const total = Option.map(Option.isSome(usage) ? stamped : Function.identity);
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
          Option.orElse(total(reported), () => usage),
        );
      }
      const { reply, sources } = outcome.result.success;
      const body = Schema.decodeOption(MessageBody)(reply.message);
      if (Option.isNone(body))
        return yield* fail(
          conversation,
          running,
          TurnError.make({ message: "The supervisor returned an empty answer." }),
          total(reply.usage),
        );
      const at = yield* now;
      const succeeded = succeedTurn(running, at, reply.saved, total(reply.usage));
      const write = store.answer(running, succeeded, Reply.make({ body: body.value, at, sources }));
      const end = yield* ended(conversation, running, succeeded, write);
      if (end.state._tag === "Succeeded")
        yield* Effect.logInfo("Supervisor turn answered", {
          conversation: conversation.id,
          turn: running.id,
          events: yield* Ref.get(storedEvents),
        });
      return end;
    }, Effect.scoped);

    /**
     * Queues the report of the requests that members answered while `turn`, which ended, ran. Logs a
     * failure instead of failing.
     */
    const followUp = (turn: Turn) =>
      permissions.followUp(turn).pipe(
        Effect.catchTags({
          ConversationStoreError: ({ operation }) =>
            Effect.logError("Follow-up turn not queued; the next start retries", { operation }),
          PermissionStoreError: ({ operation }) =>
            Effect.logError("Follow-up turn not queued; the next start retries", { operation }),
          ConversationNotFound: () => Effect.void,
        }),
      );

    /** Ends the conversation's worker, unless something woke it: then returns false. */
    const rest = (id: ConversationId) =>
      SynchronizedRef.modify(workers, (all) => {
        const copy = new Map(all);
        if (all.get(id)?.pending === true) {
          copy.set(id, { pending: false, active: Option.none() });
          return [false, copy];
        }
        copy.delete(id);
        return [true, copy];
      });

    /**
     * Runs the conversation's turns in message order until none is left, or until the next one
     * waits for its member's computer, which holds the turns after it. The computer isn't connected
     * then, or runs as many turns as it can.
     */
    const drain = Effect.fn("Conversations.drain")(function* (id: ConversationId) {
      yield* Deferred.await(recovered);
      while (true) {
        const record = yield* store.get(id);
        const next = Option.flatMap(record, ({ turns }) =>
          Option.fromUndefinedOr(turns.find(isPending)),
        );
        if (Option.isNone(record) || Option.isNone(next)) {
          if (yield* rest(id)) return;
          continue;
        }
        const pending = next.value;
        const place = yield* Effect.result(places.resolve(pending));
        if (place._tag === "Failure") {
          if (isWaiting(pending)) {
            if (yield* rest(id)) return;
            continue;
          }
          const { computer, computerName: name } = place.failure;
          const at = yield* now;
          // The computer can connect before this is stored, so the loop looks once more.
          if (yield* transitioned(pending, awaitComputer(pending, { computer, name }, at))) {
            yield* notify(record.value.conversation);
            yield* Effect.logInfo("Supervisor turn waits for its member's computer", {
              conversation: id,
              turn: pending.id,
              member: pending.member.login,
              computer,
            });
          }
          continue;
        }
        const active: Active = {
          turn: pending.id,
          cancel: yield* Deferred.make<OperatorLogin>(),
          ended: yield* Deferred.make<void>(),
        };
        yield* SynchronizedRef.update(workers, (all) =>
          new Map(all).set(id, { pending: false, active: Option.some(active) }),
        );
        const ran = yield* begin(record.value, pending, place.success.ranOn).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.succeedNone,
              onSome: (running) =>
                Effect.asSome(runTurn(record.value, running, place.success, active)),
            }),
          ),
          handover.turn,
          Effect.ensuring(Deferred.succeed(active.ended, undefined)),
          Effect.ensuring(place.success.release),
        );
        if (Option.isNone(ran)) {
          yield* Effect.logInfo(
            "The server stops; the next start runs the supervisor turn that didn't start or was cut",
            {
              conversation: id,
              turn: pending.id,
            },
          );
          return yield* SynchronizedRef.update(workers, without(id));
        }
        const end = ran.value;
        if (Option.isSome(end)) yield* followUp(end.value);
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
              SynchronizedRef.update(workers, without(id)),
            ),
          ),
          Effect.forkIn(scope),
          Effect.as(new Map(all).set(id, { pending: false, active: Option.none() })),
        );
      });

    /** Runs the turns that wait for a computer that connected, or that has a place again. */
    const resumeWaiting = Effect.fn("Conversations.resumeWaiting")(
      function* ({ member, computer }: Vacancy) {
        yield* Effect.annotateCurrentSpan({ member, computer });
        const waiting = (yield* store.open).filter(
          (turn) =>
            isWaiting(turn) && turn.member.id === member && turn.state.computer === computer,
        );
        for (const conversation of new Set(waiting.map((turn) => turn.conversation)))
          yield* wake(conversation);
        yield* Effect.logInfo("A computer takes turns again; those that wait for it start", {
          computer,
          turns: waiting.length,
        });
      },
      Effect.retry({ times: 3, schedule: Schedule.spaced("1 second") }),
      Effect.catchTag("ConversationStoreError", ({ operation }) =>
        Effect.logError("Waiting turns not resumed; the computer's next connection retries", {
          operation,
        }),
      ),
    );

    const recover = Effect.gen(function* () {
      const { cut, canceled } = yield* recoverTurns(store, notify);
      // Before reading the queued turns, so that the follow-ups that a stop left out run too.
      yield* permissions.recover;
      const open = yield* store.open;
      const waiting = new Set(open.map(({ conversation }) => conversation));
      for (const conversation of waiting) yield* wake(conversation);
      yield* Effect.logInfo("Conversations recovered", {
        cut,
        canceled,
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
    // Turns wait for it, so that it finds only the turns that an earlier process left running.
    yield* handover.released.pipe(
      Effect.andThen(recover),
      Effect.andThen(Deferred.succeed(recovered, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Stream.fromSubscription(vacancies).pipe(
      Stream.runForEach(resumeWaiting),
      Effect.forkScoped,
    );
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

    /**
     * Cancels a turn that was read as running. When its run left it as running, or no worker runs
     * it, stores the cancellation itself, so that the next start doesn't run the turn again.
     * Returns `None` when the turn's state changed first.
     */
    const cancelRunning = Effect.fn("Conversations.cancelRunning")(function* (
      conversation: Conversation,
      id: TurnId,
      by: OperatorLogin,
    ) {
      yield* Effect.annotateCurrentSpan({ conversation: conversation.id, turn: id });
      const running = yield* SynchronizedRef.get(workers);
      const active = activeOn(running, conversation.id, id);
      if (Option.isSome(active)) {
        yield* cancelRun(store, conversation.id, active.value, by);
        yield* Deferred.await(active.value.ended);
      }
      const { turns } = yield* readable(conversation.id);
      const left = turns.find((turn) => turn.id === id);
      if (left === undefined || !isRunning(left)) return Option.none<Turn>();
      const at = yield* now;
      const canceled = yield* cancelLeftTurn(store, left, at, by);
      if (Option.isNone(canceled)) return Option.none<Turn>();
      yield* notify(conversation);
      yield* followUp(canceled.value);
      return canceled;
    });

    const cancel = Effect.fn("Conversations.cancel")(function* (
      id: ConversationId,
      turnId: TurnId,
      by: OperatorLogin,
    ) {
      yield* Effect.annotateCurrentSpan({ conversation: id, turn: turnId });
      const { conversation } = yield* readable(id);
      yield* requireOn("operate", conversation);
      yield* Deferred.await(recovered);
      while (true) {
        const { turns } = yield* readable(id);
        const turn = turns.find(({ id: candidate }) => candidate === turnId);
        if (turn === undefined) return yield* TurnNotFound.make({ conversation: id, turn: turnId });
        if (isRunning(turn)) {
          const canceled = yield* cancelRunning(conversation, turnId, by);
          if (Option.isSome(canceled)) return canceled.value;
          continue;
        }
        if (!isPending(turn)) return turn;
        const at = yield* now;
        const canceled = cancelTurn(turn, at, by, Option.none());
        // The worker can start the turn between the read and this write, or have it wait.
        if (!(yield* transitioned(turn, canceled))) continue;
        yield* notify(conversation);
        yield* Effect.logInfo("Canceled a supervisor turn that hadn't started", {
          conversation: id,
          turn: turnId,
          state: turn.state._tag,
          by,
        });
        // The turns after a waiting turn wait with it.
        if (isWaiting(turn)) yield* wake(id);
        return canceled;
      }
    });

    /**
     * Refuses to move `turn` to the instance when it would fail there: it runs with the access of
     * the member who posted it, whoever moves it.
     */
    const requirePoster = Effect.fn("Conversations.requirePoster")(function* (
      conversation: Conversation,
      turn: PendingTurn,
    ) {
      const refused = (message: string) =>
        Effect.logInfo("Move refused: the turn can't run on the instance for its poster", {
          conversation: conversation.id,
          turn: turn.id,
          member: turn.member.login,
          reason: message,
        }).pipe(Effect.andThen(Effect.fail(SupervisorNotReady.make({ message }))));
      const grants = yield* access
        .posterGrants(turn.member, turn.credential)
        .pipe(Effect.catchTag("TurnAccessError", ({ message }) => refused(message)));
      if (!permits(grants, "operate", conversation.scope))
        return yield* refused(`${lostAccess(turn, conversation)}.`);
      yield* places
        .requireInstance(grants)
        .pipe(
          Effect.catchTag("SupervisorNotReady", ({ message }) =>
            refused(`The turn runs with the access of ${turn.member.login}. ${message}`),
          ),
        );
    });

    const move = Effect.fn("Conversations.move")(function* (
      id: ConversationId,
      turnId: TurnId,
      by: OperatorLogin,
    ) {
      yield* Effect.annotateCurrentSpan({ conversation: id, turn: turnId });
      const { conversation, turns } = yield* readable(id);
      yield* requireOn("operate", conversation);
      const turn = turns.find(({ id: candidate }) => candidate === turnId);
      if (turn === undefined) return yield* TurnNotFound.make({ conversation: id, turn: turnId });
      if (!isWaiting(turn)) return yield* TurnNotWaiting.make({ turn: turnId });
      const mover = yield* RequestPermissions;
      yield* places.requireInstance(mover);
      yield* requirePoster(conversation, turn);
      const moved = moveToInstance(turn);
      if (!(yield* transitioned(turn, moved))) return yield* TurnNotWaiting.make({ turn: turnId });
      yield* notify(conversation);
      yield* Effect.logInfo("Moved a waiting supervisor turn to the instance", {
        conversation: id,
        turn: turnId,
        computer: turn.state.computer,
        by,
      });
      yield* wake(id);
      return moved;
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
      cancel,
      move,
      answer: Effect.fn("Conversations.answer")(function* (id, request, answer, by) {
        yield* Deferred.await(recovered);
        return yield* permissions.answer(id, request, answer, by, wake);
      }),
    });
  }),
);
