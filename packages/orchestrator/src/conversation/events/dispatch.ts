import { SupervisorPlacement } from "@usine/agents/supervisor";
import { ChangeBus } from "@usine/core/changes";
import type { EnginePersistenceError } from "@usine/engine/engine";
import { Effect, Option } from "effect";
import type { CurrentInstance } from "../../current-instance/current-instance.ts";
import type { SupervisorStatus } from "../model.ts";
import type { QueuedMessage } from "../posting.ts";
import { SupervisorEvents, type EventJournal, type Subscription } from "./events.ts";
import { type EventMessage, groupMatches, planMessage } from "./plan.ts";

type PostEvent = (
  message: EventMessage,
  journal: EventJournal["Service"],
) => Effect.Effect<Option.Option<QueuedMessage>, EnginePersistenceError>;

export const dispatchMatches = Effect.fn("Conversations.dispatchMatches")(function* (
  journal: EventJournal["Service"],
  active: ReadonlyArray<Subscription>,
  limit: Option.Option<number>,
  post: PostEvent,
) {
  return yield* journal.transaction(
    Effect.gen(function* () {
      if (yield* journal.resolving) {
        yield* Effect.logInfo("Deferred supervisor events until a call resolves its target");
        return [];
      }
      const matches = yield* journal.matches;
      yield* Effect.annotateCurrentSpan({ matches: matches.length });
      const discard = ({ key, reason }: { key: string; reason: string }) =>
        journal
          .discard(key)
          .pipe(Effect.andThen(Effect.logInfo("Skipped supervisor event", { key, reason })));
      const { groups, discarded } = groupMatches(matches, active);
      yield* Effect.forEach(discarded, discard);
      const queued: Array<QueuedMessage> = [];
      let count = yield* journal.count;
      for (const group of groups) {
        const candidates = yield* Effect.forEach(group, (candidate) =>
          Effect.map(journal.cycles(candidate.value), (cycles) => ({ ...candidate, cycles })),
        );
        const plan = planMessage(candidates, count, limit);
        yield* Effect.forEach(plan.discarded, discard);
        if (Option.isNone(plan.message)) continue;
        const posted = yield* post(plan.message.value, journal);
        if (Option.isNone(posted)) continue;
        const { turn, at, conversation } = posted.value;
        for (const { key } of plan.selected) yield* journal.charge(key, turn, at);
        count++;
        queued.push({
          ...posted.value,
          rules: [...new Set(plan.selected.map(({ value }) => value.rule))],
        });
        yield* Effect.logInfo("Queued supervisor event turn", {
          turn,
          conversation: conversation.id,
          matches: plan.selected.length,
          count,
        });
      }
      return queued;
    }),
  );
});

export const dispatchEvents = Effect.fn("Conversations.watchEvents")(function* (
  instances: CurrentInstance["Service"],
  status: Effect.Effect<SupervisorStatus>,
  post: PostEvent,
  announce: (message: QueuedMessage) => Effect.Effect<void>,
) {
  const placement = yield* SupervisorPlacement;
  const bus = yield* ChangeBus;
  const events = yield* Effect.serviceOption(SupervisorEvents);
  if (Option.isNone(events)) return;
  const { active, journal } = events.value;
  const dispatch = Effect.fn("Conversations.dispatchEvents")(function* () {
    if (!(yield* journal.pending)) return;
    const { config } = yield* instances.get;
    const subscriptions = yield* active(config, placement);
    if (subscriptions.length > 0) {
      const current = yield* status;
      if (current._tag !== "SupervisorReady") {
        yield* Effect.logInfo("Deferred supervisor events until the supervisor is ready", {
          reason: current.reason,
        });
        return;
      }
    }
    const queued = yield* dispatchMatches(
      journal,
      subscriptions,
      config.settings.supervisorEventTurnsPerDay,
      post,
    );
    for (const message of queued) yield* announce(message);
    if (queued.length > 0)
      yield* bus.publish([
        { audience: { _tag: "Readers" }, target: { kind: "configuration", id: "instance" } },
      ]);
  });
  yield* dispatch().pipe(
    Effect.catch((error) =>
      Effect.logError("Could not dispatch supervisor events. The next cycle retries.", {
        operation: error.operation,
        cause: error.cause,
      }),
    ),
    Effect.andThen(Effect.sleep("1 second")),
    Effect.forever,
    Effect.forkScoped,
  );
});
