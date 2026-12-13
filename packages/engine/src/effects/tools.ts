import { AttemptId } from "@usine/core/attempt";
import { ChangeBus } from "@usine/core/changes";
import { EffectKey, EffectName } from "@usine/core/effect";
import { ItemRef, type ItemKey } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import type { RepositoryName } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import { INTERRUPTED_TOOL_ACTION, type ToolName } from "@usine/core/tool";
import { and, eq, sql } from "drizzle-orm";
import {
  type Brand,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Predicate,
  Schedule,
  Schema,
} from "effect";
import { durableWorker } from "./workers.ts";
import { RunDatabase } from "../database/database.ts";
import {
  attempts,
  effectApplications as actions,
  runs,
  triggerEvents,
} from "../database/schema.ts";
import { EnginePersistenceError, RunNotFoundError } from "../engine/error.ts";

export class AttemptNotFoundError extends Schema.TaggedError<
  AttemptNotFoundError,
  Brand.Brand<"@usine/engine/effects/tools/AttemptNotFoundError">
>()("AttemptNotFoundError", { attemptId: AttemptId }) {}

interface Invocation {
  readonly runId: RunId;
  readonly loopName: LoopName;
  readonly itemKey: ItemKey;
  readonly count: number;
}
interface Action {
  readonly key: EffectKey;
  readonly tool: ToolName;
  readonly args: Schema.Json;
  readonly item: Option.Option<ItemRef>;
  readonly repository: RepositoryName;
  readonly runId: RunId;
  readonly loopName: LoopName;
  readonly attemptId: AttemptId;
}
interface Answer {
  readonly isError: boolean;
  readonly text: string;
}

const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const storage = Effect.mapError((cause: unknown) =>
  EnginePersistenceError.make({ operation: "record a plugin tool call", cause }),
);
const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const unsavedResults = new Map<EffectKey, Answer>();
  const db = yield* RunDatabase;
  const bus = yield* ChangeBus;
  const endedAt = yield* now;
  const interrupted = yield* db
    .update(actions)
    .set({
      state: "failed",
      failure: INTERRUPTED_TOOL_ACTION,
      endedAt,
    })
    .where(and(eq(actions.moment, "tool"), eq(actions.state, "applying")))
    .returning({ key: actions.applicationKey })
    .execute()
    .pipe(storage);
  if (interrupted.length > 0)
    yield* Effect.logWarning("Marked interrupted tool actions failed", {
      keys: interrupted.map(({ key }) => key),
    });

  const count = Effect.fn("ToolCalls.count")(function* (attemptId: AttemptId) {
    yield* Effect.annotateCurrentSpan({ attemptId });
    const [attempt] = yield* db
      .update(attempts)
      .set({ toolCalls: sql`${attempts.toolCalls} + 1` })
      .where(eq(attempts.attemptId, attemptId))
      .returning({ runId: attempts.runId, count: attempts.toolCalls })
      .execute()
      .pipe(storage);
    if (attempt === undefined) return yield* AttemptNotFoundError.make({ attemptId });
    const [run] = yield* db
      .select({ loopName: runs.loopName, itemKey: triggerEvents.itemKey })
      .from(runs)
      .innerJoin(triggerEvents, eq(runs.eventId, triggerEvents.eventId))
      .where(eq(runs.runId, attempt.runId))
      .execute()
      .pipe(storage);
    if (run === undefined) return yield* RunNotFoundError.make({ runId: attempt.runId });
    return { ...run, ...attempt };
  });

  const lookup = Effect.fn("ToolCalls.lookup")(function* (key: EffectKey) {
    yield* Effect.annotateCurrentSpan({ key });
    const pending = unsavedResults.get(key);
    if (pending !== undefined) return Option.some(pending);
    const [prior] = yield* db
      .select({ state: actions.state, failure: actions.failure, result: actions.resultJson })
      .from(actions)
      .where(and(eq(actions.applicationKey, key), eq(actions.moment, "tool")))
      .execute();
    if (prior === undefined) return Option.none<Answer>();
    if (prior.state === "applied" && Predicate.isString(prior.result))
      return Option.some({ isError: false, text: prior.result });
    return Option.some({ isError: true, text: prior.failure ?? "this call is already running" });
  }, storage);

  const finish = Effect.fn("ToolCalls.finish")(function* (
    action: Action,
    answer: Answer,
    endedAt: string,
  ) {
    const { key, runId, attemptId, repository } = action;
    yield* Effect.annotateCurrentSpan({ key, runId, attemptId });
    const state = answer.isError ? "failed" : "applied";
    yield* db
      .update(actions)
      .set({
        state,
        endedAt,
        failure: answer.isError ? answer.text : null,
        resultJson: answer.isError ? null : answer.text,
      })
      .where(
        and(
          eq(actions.applicationKey, key),
          eq(actions.moment, "tool"),
          eq(actions.state, "applying"),
        ),
      )
      .execute();
    const audience = { _tag: "Repository", repository } as const;
    yield* bus.publish([
      { audience, target: { kind: "run", id: runId } },
      { audience, target: { kind: "attempt", id: attemptId } },
      { audience, target: { kind: "attention", id: key } },
    ]);
    yield* Effect.logInfo("Recorded agent tool action", { key, runId, attemptId, state });
  }, storage);

  const save = Effect.fn("ToolCalls.save")(function* (action: Action, answer: Answer) {
    const { key, runId, attemptId } = action;
    const fields = { key, runId, attemptId };
    yield* Effect.annotateCurrentSpan(fields);
    const finishedAt = yield* now;
    const write = finish(action, answer, finishedAt);
    yield* write.pipe(
      Effect.catchTag("EnginePersistenceError", () =>
        Effect.gen(function* () {
          unsavedResults.set(key, answer);
          yield* Effect.logWarning("Tool result write pending", fields);
          yield* write.pipe(
            Effect.tapError(() => Effect.logWarning("Retrying tool result write", fields)),
            Effect.retry(
              Schedule.min([Schedule.exponential("200 millis"), Schedule.spaced("30 seconds")]),
            ),
            Effect.delay("100 millis"),
            Effect.tap(() => Effect.sync(() => unsavedResults.delete(key))),
            Effect.forkIn(scope),
          );
        }),
      ),
    );
  });

  const record = Effect.fn("ToolCalls.record")(function* (
    action: Action,
    invoke: Effect.Effect<Answer>,
  ) {
    const { key, tool, runId, attemptId, repository, loopName, item, args } = action;
    yield* Effect.annotateCurrentSpan({ key, tool, attemptId, runId });
    const startedAt = yield* now;
    const targetJson = Option.isSome(item)
      ? yield* Schema.encodeEffect(ItemRef)(item.value).pipe(storage)
      : null;
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const [claimed] = yield* db
          .insert(actions)
          .values({
            applicationKey: key,
            effect: EffectName.make(tool),
            origin: "agent",
            moment: "tool",
            runId,
            attemptId,
            loopName,
            repository,
            startedAt,
            targetKey: Option.getOrNull(Option.map(item, (value) => value.key)),
            targetJson,
            argsJson: args,
            state: "applying",
            deferred: true,
            idempotent: false,
          })
          .onConflictDoNothing()
          .returning({ id: actions.applicationId })
          .execute()
          .pipe(storage);
        if (claimed === undefined) {
          yield* Effect.logInfo("Replayed an agent tool call", { key, tool });
          const prior = yield* lookup(key);
          return Option.getOrElse(prior, () => ({
            isError: true,
            text: "Could not read the recorded call",
          }));
        }
        const answer = yield* restore(invoke).pipe(
          Effect.onInterrupt(() =>
            save(action, {
              isError: true,
              text: "the agent stopped waiting for this call; it may have applied",
            }),
          ),
        );
        yield* save(action, answer);
        return answer;
      }),
    );
  });
  return { count, record, lookup };
});

export class ToolCalls extends Context.Service<
  ToolCalls,
  {
    readonly count: (
      attemptId: AttemptId,
    ) => Effect.Effect<
      Invocation,
      EnginePersistenceError | AttemptNotFoundError | RunNotFoundError
    >;
    readonly record: (
      action: Action,
      invoke: Effect.Effect<Answer>,
    ) => Effect.Effect<Answer, EnginePersistenceError>;
    readonly lookup: (
      key: EffectKey,
    ) => Effect.Effect<Option.Option<Answer>, EnginePersistenceError>;
  }
>()("@usine/engine/effects/tools/ToolCalls") {
  static readonly layer = Layer.effect(ToolCalls, durableWorker("tool-calls", make));
}
