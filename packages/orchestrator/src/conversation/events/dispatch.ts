import { SupervisorPlacement } from "@usine/agents/supervisor";
import { ChangeBus } from "@usine/core/changes";
import type { Conversation, ConversationId } from "@usine/core/conversation";
import { Effect, Option } from "effect";
import type { CurrentInstance } from "../../current-instance/current-instance.ts";
import type { ConversationStore } from "../store.ts";
import type { SupervisorStatus } from "../model.ts";
import { SupervisorEvents } from "./events.ts";

export const dispatchEvents = Effect.fn("Conversations.watchEvents")(function* (
  store: ConversationStore["Service"],
  instances: CurrentInstance["Service"],
  status: Effect.Effect<SupervisorStatus>,
  notify: (conversation: Conversation) => Effect.Effect<void>,
  wake: (id: ConversationId) => Effect.Effect<void>,
) {
  const placement = yield* SupervisorPlacement;
  const bus = yield* ChangeBus;
  const events = yield* Effect.serviceOption(SupervisorEvents);
  if (Option.isSome(events)) {
    const { active, journal } = events.value;
    const dispatch = Effect.fn("Conversations.dispatchEvents")(function* () {
      if (!(yield* journal.pending)) return;
      const { config } = yield* instances.get;
      const subscriptions = yield* active(config, placement);
      if (subscriptions.length > 0 && (yield* status)._tag !== "SupervisorReady") return;
      const queued = yield* journal.dispatch(
        store,
        subscriptions,
        config.settings.supervisorEventTurnsPerDay,
      );
      for (const conversation of queued) {
        yield* notify(conversation);
        yield* wake(conversation.id);
      }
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
  }
});
