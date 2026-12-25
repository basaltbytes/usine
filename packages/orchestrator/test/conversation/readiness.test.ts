import { assert, describe, it } from "@effect/vitest";
import { type SupervisorPlacementService, SupervisorUnavailable } from "@usine/agents/supervisor";
import { RequestPermissions } from "@usine/core/access";
import type { ScopedChange } from "@usine/core/changes";
import { Effect, Option, Schedule, SubscriptionRef } from "effect";
import { Conversations } from "../../src/conversation/conversations.ts";
import { ada, as, conversations, memoryStore, operator, request, until } from "./fixture.ts";
import { available, script } from "./harness.ts";

describe("the supervisor after a failed startup check", () => {
  /** A placement whose last startup check failed, and whose next one `recheck` runs and passes. */
  const failedPlacement = Effect.gen(function* () {
    const failure = SupervisorUnavailable.make({
      message: "The supervisor's startup check failed. usine retries every minute.",
    });
    const current = yield* failure.pipe(Option.some, SubscriptionRef.make);
    const pass = SubscriptionRef.set(current, Option.none());
    const sandbox: SupervisorPlacementService = {
      ...available,
      unavailable: SubscriptionRef.get(current),
      changes: SubscriptionRef.changes(current),
      checked: SubscriptionRef.get(current),
      recheck: pass.pipe(Effect.andThen(SubscriptionRef.get(current))),
    };
    return { sandbox, pass };
  });

  it.live("publishes the status to readers again when a failed startup check later passes", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { sandbox, pass } = yield* failedPlacement;
      const published: Array<ScopedChange> = [];
      const { layer } = yield* conversations(store, { scripts: [], published, sandbox });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const notices = (count: number) =>
          Effect.sync(() => published.filter(({ target }) => target.kind === "configuration")).pipe(
            Effect.filterOrFail((sent) => sent.length === count),
            Effect.retry(Schedule.spaced("5 millis")),
            Effect.timeout("25 seconds"),
            Effect.orDie,
          );
        const notice = {
          audience: { _tag: "Readers" },
          target: { kind: "configuration", id: "instance" },
        };
        const failed = yield* notices(1);
        assert.deepStrictEqual(failed, [notice]);
        yield* pass;
        const ready = yield* notices(2);
        assert.deepStrictEqual(ready, [notice, notice]);
        const status = yield* service.status;
        assert.strictEqual(status._tag, "SupervisorReady");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("takes a message after a failed startup check once a new check passes", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { sandbox } = yield* failedPlacement;
      const { layer } = yield* conversations(store, { scripts: [script("Hello")], sandbox });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation } = yield* service.start(request("Hello"), as(ada));
        yield* until(conversation.id, (turns) => turns[0]?.state._tag === "Succeeded");
      }).pipe(Effect.provideService(RequestPermissions, operator), Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});
