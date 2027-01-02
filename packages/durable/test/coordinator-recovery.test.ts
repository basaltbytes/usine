import { assert, describe, it } from "@effect/vitest";
import { childContinuation } from "@usine/agents/continuation";
import { catalog } from "@usine/agents/harness";
import {
  type ChildRequest,
  ChildSessionJournal,
  SessionInterruptedError,
  SessionOperationError,
} from "@usine/agents/runtime";
import {
  SessionTokensUpdated,
  TextOutput,
  TokenBreakdown,
  TokenCount,
  UsdAmount,
} from "@usine/core/agent/session";
import type { AttemptId } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { GatewayCredentialKind, MachineId, WorkerName } from "@usine/core/worker";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Deferred, Effect, Exit, Fiber, Option, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { conversation } from "../../agents/test/pi/conversation/fixture.ts";
import { AttemptRequest } from "../src/attempt-runtime.ts";
import { REPLACEMENT_ASSIGNMENT } from "../src/coordinator/rules.ts";
import { SavedChild } from "../src/coordinator/delegation/child.ts";
import { AttemptJournal, SessionSaved } from "../src/coordinator/journal.ts";
import type { StubChild } from "../src/testing.ts";
import {
  coordinated,
  coordinator,
  coordinatorOver,
  launchingAfter,
  nativeSession,
  orchestrator,
  receipts,
  saveSession,
  sessionsStarted,
  stored,
  summary,
  toChild,
  toParent,
  until,
  workAndReply,
} from "./coordinator-support.ts";
import {
  assertAdmitted,
  recordingSink,
  sqliteJournal,
  temporaryDatabase,
  trace,
} from "./support.ts";

/** The options of a saved child's brain, as the journal stores them. */
const SavedOptions = Schema.Struct({
  session: Schema.Struct({
    brain: Schema.Struct({ options: Schema.optionalKey(Schema.Json) }),
  }),
});

/**
 * Rewrites the saved conversation of the Attempt's first delegation, as a different version stores
 * it: with fields of a newer version, with the effort of an earlier one, with another harness, or
 * with a model that no longer decodes.
 */
const rewriteSaved = (
  database: string,
  attemptId: AttemptId,
  change: "newer-fields" | "earlier-effort" | "harness" | "undecodable",
) =>
  Effect.gen(function* () {
    const journal = yield* AttemptJournal;
    const snapshot = yield* journal.load(attemptId);
    const delegation = Option.flatMap(snapshot, ({ delegations }) =>
      Option.fromUndefinedOr(delegations[0]),
    );
    assert(Option.isSome(delegation));
    const saved = Option.flatMap(delegation.value.progress, ({ saved }) => saved);
    assert(Option.isSome(saved));
    // Read before decoding, which also accepts a brain that was saved without its options.
    const stored = yield* Schema.decodeUnknownEffect(SavedOptions)(saved.value);
    assert.deepStrictEqual(stored.session.brain.options, { effort: "high" });
    const child = yield* Schema.decodeUnknownEffect(SavedChild)(saved.value);
    const encoded = yield* Schema.encodeEffect(SavedChild)(child);
    const { session } = encoded;
    const { harness, model } = session.brain;
    const brains = {
      "earlier-effort": { harness, model, effort: "high" },
      harness: { ...session.brain, harness: "codex" },
      undecodable: { ...session.brain, model: "" },
    };
    const rewritten = yield* Schema.decodeEffect(Schema.Json)(
      change === "newer-fields"
        ? { ...encoded, newerField: true, session: { ...session, newerField: true } }
        : { ...encoded, session: { ...session, brain: brains[change] } },
    );
    yield* journal.saveProgress(
      attemptId,
      delegation.value.number,
      SessionSaved.make({ saved: rewritten, beforePrompt: false }),
    );
  }).pipe(Effect.provide(sqliteJournal(database)), Effect.orDie);

/**
 * Resumes `child` after a server restart in the conversation that the harnesses share, which then
 * loses its new process and recovers from it.
 */
const resumeAndLoseProcess = (child: ChildRequest, journal: ChildSessionJournal["Service"]) =>
  childContinuation(catalog, {
    stop: () => Effect.void,
    open: (_spec, _start, policy) =>
      Effect.gen(function* () {
        const controls = yield* conversation(child.session, {}, Option.none(), () => policy);
        const recover = controls.recover([], () => Effect.succeed("read" as const), false);
        return {
          running: {
            session: child.session,
            intervene: controls.intervene,
            interrupt: Effect.void,
            events: Stream.fromQueue(controls.channel.events),
            result: Deferred.await(controls.channel.result),
          },
          active: false,
          recover: () =>
            recover.pipe(
              Effect.andThen(controls.processLost),
              Effect.andThen(controls.processRestarted),
              Effect.andThen(recover),
            ),
        };
      }),
  })
    .launch(child)
    .pipe(Effect.scoped, Effect.provideService(ChildSessionJournal, journal));

describe("event-driven coordinator child recovery on SQLite", () => {
  it.live(
    "resumes a saved child with its committed usage and current credential after restarts",
    () =>
      Effect.gen(function* () {
        const database = yield* temporaryDatabase;
        const coordinatedRequest = coordinated("recovery/usage");
        const withCredential = (kind: "subscription" | "api-key") =>
          AttemptRequest.make({
            ...coordinatedRequest,
            gatewayCredential: Effect.succeedSome(GatewayCredentialKind.make(kind)),
          });
        const request = withCredential("subscription");
        const recording = recordingSink();
        const tokens = (totalTokens: number) =>
          TokenBreakdown.make({
            input: (totalTokens * 3) / 5,
            cachedInput: totalTokens / 5,
            cacheWrite: 0,
            output: totalTokens / 5,
          });
        const usage = (child: StubChild, totalTokens: number, costUsd: number) =>
          child.emit(
            SessionTokensUpdated.make({
              session: child.request.session,
              totalTokens: TokenCount.make(totalTokens),
              costUsd: Option.some(UsdAmount.make(costUsd)),
              breakdown: Option.some(tokens(totalTokens)),
              longContext: Option.some(tokens(totalTokens / 2)),
              processUsage: Option.some({
                totalTokens: TokenCount.make(totalTokens / 2),
                costUsd: Option.some(UsdAmount.make(costUsd / 2)),
              }),
            }),
          );
        const usageRelayed = (count: number) =>
          until(
            () =>
              recording
                .outbound()
                .filter(
                  ({ payload }) =>
                    payload._tag === "SessionEvent" &&
                    payload.event._tag === "SessionTokensUpdated",
                ).length === count,
          );
        const first = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
        yield* first.execute(request, recording.sink);
        const working = yield* first.nextChild;
        yield* saveSession(working, request);
        yield* usage(working, 1000, 0.25);
        yield* usageRelayed(1);
        yield* first.stop;
        const beforeRestart = recording.outbound().length;

        const second = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
        yield* second.execute(withCredential("api-key"), recording.sink);
        const resumed = yield* second.nextChild;
        yield* usage(resumed, 1500, 0.375);
        yield* usageRelayed(2);
        yield* second.stop;

        const third = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
        const execution = yield* third.execute(withCredential("api-key"), recording.sink);
        const resumedAgain = yield* third.nextChild;
        yield* resumedAgain.reply("Done after two restarts.");
        const report = yield* Fiber.join(execution);
        yield* third.stop;

        const committed = (totalTokens: number, costUsd: number) =>
          Option.some({
            totalTokens: TokenCount.make(totalTokens),
            costUsd: Option.some(UsdAmount.make(costUsd)),
            processUsage: Option.some({
              totalTokens: TokenCount.make(totalTokens / 2),
              costUsd: Option.some(UsdAmount.make(costUsd / 2)),
            }),
            breakdown: Option.some(tokens(totalTokens)),
            longContext: Option.some(tokens(totalTokens / 2)),
          });
        assert.deepStrictEqual(working.request.usage, Option.none());
        assert.deepStrictEqual(resumed.request.usage, committed(1000, 0.25));
        assert.deepStrictEqual(resumedAgain.request.usage, committed(1500, 0.375));
        for (const child of [resumed, resumedAgain]) {
          assert.strictEqual(child.request.session.id, working.request.session.id);
          assert.deepStrictEqual(child.request.resume, Option.some(nativeSession(request)));
          assert.deepStrictEqual(
            child.request.session.gatewayCredential,
            Option.some(GatewayCredentialKind.make("api-key")),
          );
        }
        assert.deepStrictEqual(
          working.request.session.gatewayCredential,
          Option.some(GatewayCredentialKind.make("subscription")),
        );
        // A resumed child doesn't receive the task prompt again.
        const starts = recording
          .outbound()
          .slice(beforeRestart)
          .flatMap(({ payload }) =>
            payload._tag === "SessionEvent" && payload.event._tag === "SessionStarted"
              ? [{ prompt: payload.event.prompt, serverRestarted: payload.event.serverRestarted }]
              : [],
          );
        const restarted = { prompt: Option.none(), serverRestarted: true };
        assert.deepStrictEqual(starts, [restarted, restarted]);
        assert.strictEqual(report.message, "Done after two restarts.");
        assertAdmitted(request.spec.attemptId, recording.outbound());
      }).pipe(Effect.scoped),
  );

  // Catches an upgrade that abandons the conversation of a running child and starts another one, and
  // a journal that saves a child's brain without its options.
  it.live.each([
    ["fields of a newer version", "newer-fields"],
    ["the effort of an earlier version", "earlier-effort"],
  ] as const)("resumes a saved child whose stored conversation has %s", ([, change]) =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      const request = coordinated(`recovery/${change}`);
      const recording = recordingSink();
      const first = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
      yield* first.execute(request, recording.sink);
      const working = yield* first.nextChild;
      yield* saveSession(working, request);
      yield* sessionsStarted(recording, 2);
      yield* first.stop;
      yield* rewriteSaved(database, request.spec.attemptId, change);

      const second = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
      const execution = yield* second.execute(request, recording.sink);
      const resumed = yield* second.nextChild;
      yield* resumed.reply("Done after the upgrade.");
      const report = yield* Fiber.join(execution);
      yield* second.stop;

      assert.strictEqual(resumed.request.session.id, working.request.session.id);
      assert.deepStrictEqual(resumed.request.resume, Option.some(nativeSession(request)));
      assert.strictEqual(report.message, "Done after the upgrade.");
      assertAdmitted(request.spec.attemptId, recording.outbound());
    }).pipe(Effect.scoped),
  );

  // A harness saves the conversation again on every launch, a resume included.
  for (const acknowledged of [true, false])
    it.live(
      `restores whether the saved child acknowledged its prompt (${acknowledged ? "acknowledged" : "unacknowledged"})`,
      () =>
        Effect.gen(function* () {
          const database = yield* temporaryDatabase;
          const request = coordinated(`recovery/prompted-${acknowledged}`);
          const restored: Array<boolean> = [];
          const backend = launchingAfter((child, journal) =>
            Effect.gen(function* () {
              if (Option.isSome(child.resume)) {
                restored.push(child.prompted);
                return yield* journal.started(child.resume.value);
              }
              yield* journal.started(nativeSession(request));
              if (acknowledged) yield* journal.prompted;
            }),
          );
          for (const restart of [1, 2]) {
            const process = yield* orchestrator(
              sqliteJournal(database).pipe(coordinatorOver(backend)),
            );
            yield* process.execute(request, recordingSink().sink);
            yield* process.nextChild;
            yield* process.stop;
            assert.lengthOf(restored, restart - 1);
          }
          const last = yield* orchestrator(sqliteJournal(database).pipe(coordinatorOver(backend)));
          const execution = yield* last.execute(request, recordingSink().sink);
          yield* (yield* last.nextChild).reply("Recovered.");
          const report = yield* Fiber.join(execution);
          yield* last.stop;

          assert.deepStrictEqual(restored, [acknowledged, acknowledged]);
          assert.strictEqual(report.message, "Recovered.");
        }).pipe(Effect.scoped),
    );

  it.live(
    "keeps the count of a child's lost processes across restarts and interrupts it past the limit",
    () =>
      Effect.gen(function* () {
        const database = yield* temporaryDatabase;
        const request = coordinated("recovery/continuation-limit", 1);
        const recording = recordingSink();
        const histories: Array<ReadonlyArray<number>> = [];
        const sessions: Array<string> = [];
        const backend = launchingAfter((child, journal) =>
          Effect.gen(function* () {
            histories.push(child.continuations);
            sessions.push(child.session.id);
            if (Option.isSome(child.resume)) yield* resumeAndLoseProcess(child, journal);
          }),
        );
        for (const restart of [0, 1, 2, 3]) {
          const process = yield* orchestrator(
            sqliteJournal(database).pipe(coordinatorOver(backend)),
          );
          yield* process.execute(request, recording.sink);
          const child = yield* process.nextChild;
          if (restart === 0) {
            yield* saveSession(child, request);
            yield* sessionsStarted(recording, 2);
          }
          yield* process.stop;
        }
        const last = yield* orchestrator(sqliteJournal(database).pipe(coordinatorOver(backend)));
        const failure = yield* last.attempts.execute(request, recording.sink).pipe(Effect.flip);
        yield* last.stop;

        assert.deepStrictEqual(
          histories.map((history) => history.length),
          [0, 0, 1, 2, 3],
        );
        assert.deepStrictEqual(histories[4]?.slice(0, 2), histories[3]);
        assert.strictEqual(new Set(sessions).size, 1);
        assert.strictEqual(failure._tag, "InfraFailure");
        assert.strictEqual(
          failure.message,
          "Child 1 was interrupted and couldn't resume, and the 1-child budget has no room for a replacement: The child reached its limit of three continuations within ten minutes",
        );
        assertAdmitted(request.spec.attemptId, recording.outbound());
      }).pipe(Effect.scoped),
  );

  const unresumable = {
    worker: "the original worker, machine, or checkout is unavailable",
    machine: "the original worker, machine, or checkout is unavailable",
    checkout: "the original worker, machine, or checkout is unavailable",
    harness: "harness mismatch (saved codex, current claude)",
    "harness-stop-fails":
      "the saved child may still be running because stopping it before the harness change failed: SSH connection unavailable",
    undecodable: "the saved conversation no longer decodes",
  } as const;
  for (const [change, reason] of Object.entries(unresumable))
    it.live(`interrupts a saved child that can't continue after a restart (${change})`, () =>
      Effect.gen(function* () {
        const database = yield* temporaryDatabase;
        const request = coordinated(`recovery/unresumable-${change}`, 1);
        const attemptId = request.spec.attemptId;
        const recording = recordingSink();
        const stops: Array<ChildRequest> = [];
        const backend = launchingAfter(
          () => Effect.void,
          (child) =>
            Effect.sync(() => stops.push(child)).pipe(
              Effect.andThen(
                change === "harness-stop-fails"
                  ? SessionOperationError.make({
                      operation: "interrupt",
                      sessionId: Option.some(child.session.id),
                      message: "SSH connection unavailable",
                      cause: "SSH connection unavailable",
                    })
                  : Effect.void,
              ),
            ),
        );
        const first = yield* orchestrator(sqliteJournal(database).pipe(coordinatorOver(backend)));
        yield* first.execute(request, recording.sink);
        const working = yield* first.nextChild;
        yield* saveSession(working, request);
        yield* sessionsStarted(recording, 2);
        // A held and paused child with a queued message, whose supervision the failure must end.
        yield* first.attempts.intervene(
          attemptId,
          toChild(
            working.request.session.id,
            AttemptChannel.OperatorMessage.make({ message: "Review this with me." }),
          ),
        );
        yield* first.attempts.intervene(
          attemptId,
          toChild(working.request.session.id, AttemptChannel.Interrupt.make()),
        );
        const supervised = yield* stored(database, attemptId);
        yield* first.stop;
        if (change === "harness" || change === "harness-stop-fails" || change === "undecodable")
          yield* rewriteSaved(
            database,
            attemptId,
            change === "undecodable" ? "undecodable" : "harness",
          );
        const beforeRestart = recording.outbound().length;

        const second = yield* orchestrator(sqliteJournal(database).pipe(coordinatorOver(backend)));
        const attached = AttemptRequest.make({
          ...request,
          worker: change === "worker" ? WorkerName.make("replacement") : request.worker,
          machine:
            change === "machine" ? Option.some(MachineId.make("replacement")) : request.machine,
          cwd: change === "checkout" ? "/workspace/replacement" : request.cwd,
        });
        const failure = yield* second.attempts.execute(attached, recording.sink).pipe(Effect.flip);
        const after = yield* stored(database, attemptId);
        yield* second.stop;

        assert.strictEqual(failure._tag, "InfraFailure");
        assert.strictEqual(
          failure.message,
          `Child 1 was interrupted and couldn't resume, and the 1-child budget has no room for a replacement: ${reason}`,
        );
        assert.deepStrictEqual(
          stops.map(({ session, resume }) => ({ harness: session.brain.harness, resume })),
          change === "harness" || change === "harness-stop-fails"
            ? [{ harness: "codex", resume: Option.some(nativeSession(request)) }]
            : [],
        );
        assert.deepStrictEqual(
          Option.map(supervised, ({ supervision, inputs }) => ({
            supervision: supervision.map(({ held, paused }) => ({ held, paused })),
            inputs: inputs.length,
          })),
          Option.some({ supervision: [{ held: true, paused: true }], inputs: 1 }),
        );
        assert.deepStrictEqual(
          Option.map(after, ({ supervision, inputs }) => ({ supervision, inputs })),
          Option.some({ supervision: [], inputs: [] }),
        );
        const outbound = recording.outbound().slice(beforeRestart);
        assert.deepStrictEqual(receipts(outbound).map(summary), [
          {
            input: 1,
            applied: false,
            message:
              "The child stopped before it read this message. Send it again if it still applies.",
          },
        ]);
        assert.deepStrictEqual(trace(outbound).slice(-3), [
          "child.SessionFinished",
          "InterventionRejected",
          "Failed",
        ]);
        assertAdmitted(attemptId, recording.outbound());
      }).pipe(Effect.scoped),
    );

  it.live("interrupts a resumed child whose restored operator input no longer decodes", () =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      const request = coordinated("recovery/undecodable-input", 1);
      const attemptId = request.spec.attemptId;
      const recording = recordingSink();
      const first = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
      yield* first.execute(request, recording.sink);
      const working = yield* first.nextChild;
      yield* saveSession(working, request);
      yield* sessionsStarted(recording, 2);
      yield* first.attempts.intervene(
        attemptId,
        toChild(working.request.session.id, AttemptChannel.Steer.make({ message: "Rebase." })),
      );
      yield* first.stop;
      // As a version whose operator actions changed leaves the queued input.
      const rewritten = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE usine_attempt_inputs SET intervention = ${'{"action":{"_tag":"Retired"}}'} WHERE attempt_id = ${attemptId}`;
        return yield* sql<{ readonly count: number }>`SELECT changes() AS count`;
      }).pipe(Effect.provide(SqliteClient.layer({ filename: database })), Effect.orDie);
      const beforeRestart = recording.outbound().length;

      const second = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
      const ended = yield* second.attempts
        .execute(request, recording.sink)
        .pipe(Effect.exit, Effect.timeoutOption("3 seconds"));
      const after = yield* stored(database, attemptId);
      yield* second.stop;

      assert.deepStrictEqual(rewritten, [{ count: 1 }]);
      assert(Option.isSome(ended), "the resumed child ran without its restored input");
      assert(Exit.isFailure(ended.value));
      const failure = yield* Effect.flip(ended.value);
      assert.strictEqual(failure._tag, "InfraFailure");
      assert.strictEqual(
        failure.message,
        "Child 1 was interrupted and couldn't resume, and the 1-child budget has no room for a replacement: the saved operator messages no longer decode",
      );
      assert.deepStrictEqual(
        Option.map(after, ({ inputs }) => inputs),
        Option.some([]),
      );
      const outbound = recording.outbound().slice(beforeRestart);
      assert.deepStrictEqual(receipts(outbound), []);
      assert.strictEqual(trace(outbound).at(-1), "Failed");
      assertAdmitted(attemptId, recording.outbound());
    }).pipe(Effect.scoped),
  );

  it.live("keeps the output of a resumed child from before the restart", () =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      const request = coordinated("recovery/output");
      const attemptId = request.spec.attemptId;
      const recording = recordingSink();
      const first = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
      yield* first.execute(request, recording.sink);
      const working = yield* first.nextChild;
      yield* saveSession(working, request);
      yield* working.emit(TextOutput.make({ session: working.request.session, text: "Read it." }));
      yield* until(() => trace(recording.outbound()).includes("child.TextOutput"));
      yield* first.stop;

      const second = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
      const execution = yield* second.execute(request, recording.sink);
      const resumed = yield* second.nextChild;
      yield* resumed.reply("Fixed it.");
      const report = yield* Fiber.join(execution);
      const after = yield* stored(database, attemptId);
      yield* second.stop;

      assert.strictEqual(report.message, "Fixed it.");
      assert.deepStrictEqual(
        Option.flatMap(after, ({ delegations }) =>
          Option.flatMap(Option.fromUndefinedOr(delegations[0]), ({ progress }) =>
            Option.map(progress, ({ output }) => output),
          ),
        ),
        Option.some("Read it.\nFixed it.\n"),
      );
    }).pipe(Effect.scoped),
  );

  for (const failure of ["reopen", "crash"] as const)
    it.live(`replaces a resumed child that fails (${failure}), without its restored input`, () =>
      Effect.gen(function* () {
        const database = yield* temporaryDatabase;
        const request = coordinated(`recovery/replaced-${failure}`, 2);
        const attemptId = request.spec.attemptId;
        const recording = recordingSink();
        const first = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
        yield* first.execute(request, recording.sink);
        const working = yield* first.nextChild;
        yield* saveSession(working, request);
        yield* sessionsStarted(recording, 2);
        yield* first.attempts.intervene(
          attemptId,
          toParent(AttemptChannel.Steer.make({ message: "Fix the third finding." })),
        );
        yield* first.stop;
        const beforeRestart = recording.outbound().length;

        const backend = launchingAfter((child) =>
          failure === "reopen" && Option.isSome(child.resume)
            ? SessionInterruptedError.make({
                sessionId: child.session.id,
                message: "The saved native conversation is unavailable",
              })
            : Effect.void,
        );
        const second = yield* orchestrator(sqliteJournal(database).pipe(coordinatorOver(backend)));
        const execution = yield* second.execute(request, recording.sink);
        if (failure === "crash") {
          const resumed = yield* second.nextChild;
          assert.deepStrictEqual(
            resumed.request.unread.map(({ message }) => message),
            ["Fix the third finding."],
          );
          yield* resumed.crash("ssh: closed");
        }
        const replacement = yield* second.nextChild;
        yield* replacement.reply("Finished from the checkout.");
        const report = yield* Fiber.join(execution);
        const delivered = yield* replacement.interventions;
        const after = yield* stored(database, attemptId);
        yield* second.stop;

        assert.notStrictEqual(replacement.request.session.id, working.request.session.id);
        assert.isTrue(Option.isNone(replacement.request.resume));
        assert.include(replacement.request.prompt, REPLACEMENT_ASSIGNMENT);
        assert.deepStrictEqual(replacement.request.unread, []);
        assert.deepStrictEqual(delivered, []);
        assert.strictEqual(report.message, "Finished from the checkout.");
        assert.deepStrictEqual(receipts(recording.outbound().slice(beforeRestart)).map(summary), [
          {
            input: 1,
            applied: false,
            message:
              "The child stopped before it read this message. Send it again if it still applies.",
          },
        ]);
        assert.deepStrictEqual(
          Option.map(after, ({ inputs }) => inputs),
          Option.some([]),
        );
        assertAdmitted(attemptId, recording.outbound());
      }).pipe(Effect.scoped),
    );

  it.live("starts another turn of a held idle child resumed after a restart on a steer", () =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      const request = coordinated("recovery/held-idle-steer");
      const attemptId = request.spec.attemptId;
      const recording = recordingSink();
      const first = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
      yield* first.execute(request, recording.sink);
      const working = yield* first.nextChild;
      yield* saveSession(working, request);
      yield* sessionsStarted(recording, 2);
      yield* first.attempts.intervene(
        attemptId,
        toParent(AttemptChannel.OperatorMessage.make({ message: "Why skip the tests?" })),
      );
      // The child answers the message and waits under the Hold when the orchestrator stops.
      yield* working.reply("The tests need a database.");
      yield* until(() => trace(recording.outbound()).includes("child.SessionIdle"));
      yield* until(() => receipts(recording.outbound()).length === 2);
      yield* first.stop;
      const beforeRestart = recording.outbound().length;

      const second = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
      const execution = yield* second.execute(request, recording.sink);
      const resumed = yield* second.nextChild;
      yield* second.attempts.intervene(
        attemptId,
        toParent(AttemptChannel.Steer.make({ message: "Add the database to CI." })),
      );
      yield* resumed.reply("Added the database to CI.");
      // The Hold outlives the restart, so the new report waits for the release.
      const early = yield* Fiber.join(execution).pipe(Effect.timeoutOption("200 millis"));
      yield* second.attempts.intervene(attemptId, toParent(AttemptChannel.Release.make()));
      const report = yield* Fiber.join(execution);
      const delivered = yield* resumed.interventions;
      yield* second.stop;

      const child = resumed.request.session.id;
      assert.isTrue(resumed.request.held);
      assert.deepStrictEqual(resumed.request.idle, Option.some("The tests need a database."));
      assert.isTrue(Option.isNone(early));
      assert.deepStrictEqual(
        delivered.map(({ _tag }) => _tag),
        ["Steer", "Release"],
      );
      assert.deepStrictEqual(receipts(recording.outbound().slice(beforeRestart)).map(summary), [
        { input: 2, applied: true, held: true, paused: false, queued: false, forwardedTo: child },
        { input: 3, applied: true, held: false, paused: false, queued: false, forwardedTo: child },
      ]);
      assert.strictEqual(report.message, "Added the database to CI.");
      assertAdmitted(attemptId, recording.outbound());
    }).pipe(Effect.scoped),
  );

  it.live("keeps a paused child paused after a restart until a steer resumes it", () =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      const request = coordinated("recovery/paused");
      const attemptId = request.spec.attemptId;
      const recording = recordingSink();
      const first = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
      yield* first.execute(request, recording.sink);
      const working = yield* first.nextChild;
      yield* saveSession(working, request);
      yield* sessionsStarted(recording, 2);
      yield* first.attempts.intervene(attemptId, toParent(AttemptChannel.Interrupt.make()));
      yield* until(() => receipts(recording.outbound()).length === 1);
      yield* first.stop;
      const beforeRestart = recording.outbound().length;

      const second = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
      const execution = yield* second.execute(request, recording.sink);
      const resumed = yield* second.nextChild;
      // A Release ends a Hold only; the restored pause waits for guidance.
      yield* second.attempts.intervene(attemptId, toParent(AttemptChannel.Release.make()));
      yield* second.attempts.intervene(
        attemptId,
        toParent(AttemptChannel.Steer.make({ message: "Continue with the docs." })),
      );
      yield* workAndReply(resumed, "Finished the docs.");
      const report = yield* Fiber.join(execution);
      const delivered = yield* resumed.interventions;
      yield* second.stop;

      assert.isTrue(resumed.request.paused);
      assert.isFalse(resumed.request.held);
      assert.deepStrictEqual(
        delivered.map(({ _tag }) => _tag),
        ["Release", "Steer"],
      );
      const states = recording
        .outbound()
        .slice(beforeRestart)
        .flatMap(({ payload }) =>
          payload._tag === "InterventionApplied"
            ? [{ held: payload.state.held, paused: payload.state.paused }]
            : [],
        );
      assert.deepStrictEqual(states, [
        { held: false, paused: true },
        { held: false, paused: false },
      ]);
      assert.strictEqual(report.message, "Finished the docs.");
      assertAdmitted(attemptId, recording.outbound());
    }).pipe(Effect.scoped),
  );
});
