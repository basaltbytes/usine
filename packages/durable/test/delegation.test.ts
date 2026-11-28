import { assert, describe, it } from "@effect/vitest";
import {
  ChildBackend,
  type ChildRequest,
  ChildSessionJournal,
  ContinuationMismatchError,
  type RunningSession,
} from "@usine/agents/runtime";
import {
  type AgentSessionEvent,
  AgentSessionId,
  ChildSessionBudget,
  ChildSessionCount,
  HarnessSession,
  HarnessSessionId,
} from "@usine/core/agent/session";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { MachineId, WorkerName } from "@usine/core/worker";
import { Deferred, Effect, Fiber, Option, Queue, Schema, Semaphore } from "effect";
import type { AttemptRequest } from "../src/attempt-runtime.ts";
import { delegate } from "../src/coordinator/delegation/delegation.ts";
import {
  type ChildDelivery,
  type DelegationAttachment,
  SavedChild,
} from "../src/coordinator/delegation/journal.ts";
import { childSessionId, parentSessionId } from "../src/coordinator/sessions.ts";
import { stubChildBackendLayer, StubChildren } from "../src/testing.ts";
import { memoryJournal } from "./memory-journal.ts";
import { attemptRequest } from "./support.ts";

/** The in-process state of one test Attempt, with the events and deliveries it relayed. */
const testHub = Effect.gen(function* () {
  const attached = yield* Deferred.make<AttemptRequest>();
  const attachment: DelegationAttachment = {
    isAttached: Deferred.isDone(attached),
    next: Effect.map(Deferred.await(attached), (request) => ({
      request,
      stopped: Effect.succeed(false),
    })),
  };
  return {
    attached,
    attachment,
    children: new Map<AgentSessionId, RunningSession>(),
    childSpawns: new Set<string>(),
    childInputs: new Set<number>(),
    routing: yield* Semaphore.make(1),
    queue: yield* Queue.unbounded<
      { readonly _tag: "Event"; readonly event: AgentSessionEvent } | ChildDelivery
    >(),
  };
});

/**
 * Starts one delegation, after an `execute` call supplied the child host, and returns its fiber.
 * `afterDelivery` runs after each delivery that the delegation sends to the hub.
 */
const start = (
  attemptId: string,
  memory: ReturnType<typeof memoryJournal>,
  afterDelivery: Effect.Effect<void> = Effect.void,
) =>
  Effect.gen(function* () {
    const request = attemptRequest(attemptId);
    const hub = yield* testHub;
    yield* Deferred.succeed(hub.attached, request);
    const backend = yield* ChildBackend;
    const fiber = yield* Effect.forkChild(
      delegate(backend, {
        spec: request.spec,
        hub: {
          children: hub.children,
          childSpawns: hub.childSpawns,
          childInputs: hub.childInputs,
          routing: hub.routing,
          attachment: hub.attachment,
          event: (event) => Queue.offer(hub.queue, { _tag: "Event", event }).pipe(Effect.asVoid),
          delivery: (delivery) =>
            Queue.offer(hub.queue, delivery).pipe(Effect.andThen(afterDelivery)),
        },
        journal: memory.journal,
        call: memory.call,
        assignment: "Finish the task",
      }),
    );
    return { fiber, hub };
  });

describe("delegate", () => {
  it.effect("returns the child's final message as Reported", () =>
    Effect.gen(function* () {
      const memory = memoryJournal();
      const { fiber, hub } = yield* start("delegation/reported", memory);
      const child = yield* (yield* StubChildren).next;
      yield* child.reply("Finished.");
      const outcome = yield* Fiber.join(fiber);

      assert.deepStrictEqual(outcome, {
        _tag: "Reported",
        sessionId: child.request.session.id,
        report: "Finished.",
        answeredOperator: false,
      });
      assert.strictEqual(memory.attempt.children, 1);
      assert.deepStrictEqual(memory.delegation.count, Option.some(1));
      assert.strictEqual(memory.delegation.output, "Finished.\n");
      assert.deepStrictEqual(memory.published, [{ childSessionId: child.request.session.id }]);
      assert.isFalse(hub.children.has(child.request.session.id));
    }).pipe(Effect.provide(stubChildBackendLayer)),
  );

  it.effect("returns a reserved report as Reserved and reports it to the call", () =>
    Effect.gen(function* () {
      const memory = memoryJournal();
      const { fiber } = yield* start("delegation/reserved", memory);
      const child = yield* (yield* StubChildren).next;
      yield* child.block("The repository is archived.");
      const outcome = yield* Fiber.join(fiber);

      assert.strictEqual(outcome._tag, "Reserved");
      if (outcome._tag !== "Reserved") return;
      assert.strictEqual(outcome.sessionId, child.request.session.id);
      assert.strictEqual(outcome.report._tag, "AgentBlockedError");
      assert.strictEqual(outcome.report.message, "The repository is archived.");
      assert.deepStrictEqual(memory.attempt.reports, [
        {
          _tag: "Reserved",
          sessionId: child.request.session.id,
          report: {
            kind: "blocked",
            message: "The repository is archived.",
            resetsAt: Option.none(),
          },
        },
      ]);
    }).pipe(Effect.provide(stubChildBackendLayer)),
  );

  it.live("keeps the child's report from the parent until the operator's Hold ends", () =>
    Effect.gen(function* () {
      const sessionId = AgentSessionId.make("parent:delegation/held:child:1");
      const memory = memoryJournal();
      memory.attempt.held = [sessionId];
      const { fiber, hub } = yield* start("delegation/held", memory);
      const child = yield* (yield* StubChildren).next;
      assert.strictEqual(child.request.session.id, sessionId);
      yield* child.reply("Finished.");
      // Release the child alone: its result resolves while the journal still records the Hold.
      const running = hub.children.get(sessionId);
      assert.isDefined(running);
      if (running === undefined) return;
      yield* running.intervene(AttemptChannel.Release.make(), () => Effect.void);
      const early = yield* Fiber.join(fiber).pipe(Effect.timeoutOption("300 millis"));
      assert.isTrue(Option.isNone(early));

      yield* memory.release(sessionId);
      const outcome = yield* Fiber.join(fiber);
      assert.deepStrictEqual(outcome, {
        _tag: "Reported",
        sessionId,
        report: "Finished.",
        answeredOperator: false,
      });
    }).pipe(Effect.provide(stubChildBackendLayer), Effect.timeout("10 seconds")),
  );

  it.effect("returns Interrupted for a resumed delegation without a saved conversation", () =>
    Effect.gen(function* () {
      const sessionId = AgentSessionId.make("parent:delegation/interrupted:child:1");
      const memory = memoryJournal();
      memory.attempt.children = 1;
      memory.attempt.held = [sessionId];
      memory.delegation.count = Option.some(1);
      memory.delegation.launched = true;
      memory.delegation.output = "Partial work\n";
      const { fiber, hub } = yield* start("delegation/interrupted", memory);
      const outcome = yield* Fiber.join(fiber);

      assert.deepStrictEqual(outcome, {
        _tag: "Interrupted",
        sessionId,
        reason: "the child did not commit a saved conversation",
        output: "Partial work\n",
      });
      assert.deepStrictEqual(memory.attempt.held, []);
      assert.strictEqual(memory.attempt.children, 1);
      assert.strictEqual(hub.childSpawns.size, 0);
    }).pipe(Effect.provide(stubChildBackendLayer)),
  );

  it.effect("resumes a delegation that saved its conversation before its launch returned", () =>
    Effect.gen(function* () {
      const request = attemptRequest("delegation/saved-not-launched");
      const sessionId = childSessionId(request.spec.attemptId, 1);
      const harnessSession = HarnessSession.make({
        id: HarnessSessionId.make("native-1"),
        cwd: request.cwd,
      });
      const memory = memoryJournal();
      memory.attempt.children = 1;
      memory.delegation.count = Option.some(1);
      memory.delegation.output = "Partial work\n";
      // A stop after the harness reported its session and before `launch` returned.
      const saved = yield* Schema.encodeEffect(SavedChild)(
        SavedChild.make({
          session: {
            id: sessionId,
            parentId: parentSessionId(request.spec.attemptId),
            agent: request.spec.agent.name,
            brain: request.spec.agent.brain,
          },
          usage: Option.none(),
          harnessSession,
          worker: request.worker,
          machine: Option.none(),
        }),
      );
      memory.delegation.saved = Option.some(saved);
      const { fiber } = yield* start("delegation/saved-not-launched", memory);
      const child = yield* (yield* StubChildren).next;
      yield* child.reply("Finished.");
      const outcome = yield* Fiber.join(fiber);

      assert.strictEqual(child.request.session.id, sessionId);
      assert.deepStrictEqual(child.request.resume, Option.some(harnessSession));
      assert.strictEqual(outcome._tag, "Reported");
      assert.strictEqual(memory.delegation.output, "Partial work\nFinished.\n");
      assert.strictEqual(memory.attempt.children, 1);
    }).pipe(Effect.provide(stubChildBackendLayer)),
  );

  it.effect("delivers a restored input once when the child reads it as the delegation ends", () =>
    Effect.gen(function* () {
      const attemptId = "delegation/restored-input-read";
      const request = attemptRequest(attemptId);
      const sessionId = childSessionId(request.spec.attemptId, 1);
      const memory = memoryJournal();
      memory.attempt.children = 1;
      memory.delegation.count = Option.some(1);
      const saved = yield* Schema.encodeEffect(SavedChild)(
        SavedChild.make({
          session: {
            id: sessionId,
            parentId: parentSessionId(request.spec.attemptId),
            agent: request.spec.agent.name,
            brain: request.spec.agent.brain,
          },
          usage: Option.none(),
          harnessSession: HarnessSession.make({
            id: HarnessSessionId.make("native-1"),
            cwd: request.cwd,
          }),
          worker: request.worker,
          machine: request.machine,
        }),
      );
      memory.delegation.saved = Option.some(saved);
      const steer = AttemptChannel.Steer.make({ message: "Fix the third finding." });
      memory.attempt.queued.push({
        child: sessionId,
        inputSequence: AttemptChannel.Sequence.make(1),
        intervention: AttemptChannel.Intervention.make({
          operator: "PhilDL",
          target: AttemptChannel.ChildTarget.make({ sessionId }),
          action: steer,
        }),
      });
      const backend = yield* ChildBackend;
      const journal = yield* Deferred.make<ChildSessionJournal["Service"]>();
      const read = AttemptChannel.InterventionState.make({ held: false, paused: false });
      // The child reports its read of the input while the delegation's finalizer settles it.
      const { fiber, hub } = yield* start(
        attemptId,
        memory,
        Deferred.await(journal).pipe(
          Effect.flatMap((saving) => saving.delivered(steer.id, Option.some(read))),
        ),
      ).pipe(
        Effect.provideService(
          ChildBackend,
          ChildBackend.of({
            ...backend,
            launch: (childRequest) =>
              ChildSessionJournal.pipe(
                Effect.tap((saving) => Deferred.succeed(journal, saving)),
                Effect.andThen(backend.launch(childRequest)),
              ),
          }),
        ),
      );
      const child = yield* (yield* StubChildren).next;
      assert.deepStrictEqual(
        child.request.unread.map(({ id }) => id),
        [steer.id],
      );
      yield* child.reply("Fixed the third finding.");
      const outcome = yield* Fiber.join(fiber);

      assert.strictEqual(outcome._tag, "Reported");
      const deliveries = (yield* Queue.clear(hub.queue)).flatMap((item) =>
        item._tag === "Delivery" ? [item] : [],
      );
      // The finalizer took the input first, so the child's report finds nothing to settle.
      assert.deepStrictEqual(
        deliveries.map(({ inputSequence, delivered }) => ({
          inputSequence,
          read: Option.isSome(delivered),
        })),
        [{ inputSequence: 1, read: false }],
      );
    }).pipe(Effect.provide(stubChildBackendLayer)),
  );

  for (const changed of ["worker", "machine", "checkout", "home"] as const) {
    it.effect(`interrupts an unfinished launch when its saved ${changed} changed`, () =>
      Effect.gen(function* () {
        const attemptId = `delegation/unfinished-changed-${changed}`;
        const request = attemptRequest(attemptId);
        const sessionId = childSessionId(request.spec.attemptId, 1);
        const harnessSession = HarnessSession.make({
          id: HarnessSessionId.make("native-1"),
          cwd: changed === "checkout" ? "/workspace/previous" : request.cwd,
        });
        const memory = memoryJournal();
        memory.attempt.children = 1;
        memory.delegation.count = Option.some(1);
        memory.delegation.launched = false;
        memory.delegation.prompted = false;
        memory.delegation.output = "Partial work\n";
        const saved = yield* Schema.encodeEffect(SavedChild)(
          SavedChild.make({
            session: {
              id: sessionId,
              parentId: parentSessionId(request.spec.attemptId),
              agent: request.spec.agent.name,
              brain: request.spec.agent.brain,
            },
            usage: Option.none(),
            harnessSession,
            worker: changed === "worker" ? WorkerName.make("previous") : request.worker,
            machine:
              changed === "machine" ? Option.some(MachineId.make("previous")) : request.machine,
          }),
        );
        memory.delegation.saved = Option.some(saved);
        const mismatch = ContinuationMismatchError.make({
          sessionId,
          field: "home",
          message: "Cannot resume claude: home mismatch",
        });
        const launches: Array<ChildRequest> = [];
        const backend = yield* ChildBackend;
        const { fiber } = yield* start(attemptId, memory).pipe(
          Effect.provideService(
            ChildBackend,
            ChildBackend.of({
              ...backend,
              launch: (childRequest) =>
                Effect.gen(function* () {
                  launches.push(childRequest);
                  return yield* mismatch;
                }),
            }),
          ),
        );
        const outcome = yield* Fiber.join(fiber);

        assert.deepStrictEqual(outcome, {
          _tag: "Interrupted",
          sessionId,
          reason:
            changed === "home"
              ? mismatch.message
              : "the original worker, machine, or checkout is unavailable",
          output: "Partial work\n",
        });
        assert.deepStrictEqual(
          launches.map((launch) => launch.resume),
          changed === "home" ? [Option.some(harnessSession)] : [],
        );
        assert.strictEqual(memory.attempt.children, 1);
        assert.deepStrictEqual(memory.delegation.count, Option.some(1));
        assert.isFalse(memory.delegation.launched);
        assert.deepStrictEqual(memory.attempt.reports, []);
      }).pipe(Effect.provide(stubChildBackendLayer)),
    );
  }

  it.effect("returns BudgetExceeded without launching a child past the budget", () =>
    Effect.gen(function* () {
      const memory = memoryJournal(undefined, undefined, 1);
      memory.attempt.children = 1;
      const { fiber, hub } = yield* start("delegation/budget", memory);
      const outcome = yield* Fiber.join(fiber);

      assert.deepStrictEqual(outcome, {
        _tag: "BudgetExceeded",
        attempted: ChildSessionCount.make(2),
        max: ChildSessionBudget.make(1),
      });
      assert.deepStrictEqual(memory.attempt.refused, Option.some({ attempted: 2, max: 1 }));
      assert.deepStrictEqual(memory.delegation.count, Option.some(2));
      assert.strictEqual(hub.childSpawns.size, 0);
    }).pipe(Effect.provide(stubChildBackendLayer)),
  );

  it.effect("fails a fresh delegation whose child ends without a report", () =>
    Effect.gen(function* () {
      const memory = memoryJournal();
      const { fiber } = yield* start("delegation/crashed", memory);
      const child = yield* (yield* StubChildren).next;
      yield* child.crash("unexpected end of output");
      const error = yield* Fiber.join(fiber).pipe(Effect.flip);

      assert.strictEqual(error._tag, "SessionOperationError");
      assert.deepStrictEqual(memory.attempt.reports, [
        {
          _tag: "Infrastructure",
          sessionId: child.request.session.id,
          message: "unexpected end of output",
        },
      ]);
    }).pipe(Effect.provide(stubChildBackendLayer)),
  );

  it.effect("returns the child's report when a progress checkpoint fails", () =>
    Effect.gen(function* () {
      const memory = memoryJournal();
      memory.failing.add("saveOutput");
      const { fiber } = yield* start("delegation/checkpoint-failed", memory);
      const child = yield* (yield* StubChildren).next;
      yield* child.reply("Finished.");
      const outcome = yield* Fiber.join(fiber);

      assert.deepStrictEqual(outcome, {
        _tag: "Reported",
        sessionId: child.request.session.id,
        report: "Finished.",
        answeredOperator: false,
      });
      assert.strictEqual(memory.delegation.output, "");
    }).pipe(Effect.provide(stubChildBackendLayer)),
  );

  it.effect("fails the delegation when the journal fails outside a progress checkpoint", () =>
    Effect.gen(function* () {
      const memory = memoryJournal();
      memory.failing.add("holdEnded");
      const { fiber } = yield* start("delegation/journal-failed", memory);
      const child = yield* (yield* StubChildren).next;
      yield* child.reply("Finished.");
      const error = yield* Fiber.join(fiber).pipe(Effect.flip);

      assert.strictEqual(error._tag, "JournalError");
      if (error._tag !== "JournalError") return;
      assert.strictEqual(error.operation, "holdEnded");
    }).pipe(Effect.provide(stubChildBackendLayer)),
  );
});
