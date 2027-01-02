import { assert, it } from "@effect/vitest";
import type { ChildRequest } from "@usine/agents/runtime";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { type RepositoryTrust, repositoryTrust } from "@usine/core/attempt/trust";
import { Deferred, Effect, Fiber, Logger, Option } from "effect";
import { AttemptRequest } from "../src/attempt-runtime.ts";
import {
  coordinated,
  coordinator,
  coordinatorOver,
  launchingAfter,
  nativeSession,
  orchestrator,
  until,
} from "./coordinator-support.ts";
import { recordingSink, sqliteJournal, temporaryDatabase, trace } from "./support.ts";

const decisions: ReadonlyArray<{
  readonly name: string;
  readonly trust: Option.Option<RepositoryTrust>;
  readonly trusted: boolean;
  readonly logged: Readonly<Record<string, string>>;
}> = [
  {
    name: "trusted",
    trust: Option.some(repositoryTrust("members", "repository")),
    trusted: true,
    logged: { repositoryTrust: "Trusted", mode: "members", reason: "repository-branch" },
  },
  {
    name: "locked",
    trust: Option.some(repositoryTrust("members", "fork")),
    trusted: false,
    logged: { repositoryTrust: "Locked", mode: "members", reason: "fork" },
  },
  {
    name: "stored-without-a-decision",
    trust: Option.none(),
    trusted: false,
    logged: { repositoryTrust: "Locked", reason: "unknown" },
  },
];

// Catches a replacement child that works without the repository's instructions.
it.live("gives a replacement child the decision of its attempt", () =>
  Effect.gen(function* () {
    const database = yield* temporaryDatabase;
    const base = coordinated("coordinator/trust/replacement");
    const request = AttemptRequest.make({
      ...base,
      spec: AttemptChannel.RunSpec.make({
        ...base.spec,
        repositoryTrust: Option.some(repositoryTrust("members", "repository")),
      }),
    });
    const recording = recordingSink();
    // The process stops before the first child saves its session.
    const first = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
    yield* first.execute(request, recording.sink);
    const interrupted = yield* first.nextChild;
    yield* until(() => trace(recording.outbound()).includes("child.SessionStarted"));
    yield* first.stop;
    const second = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
    const execution = yield* second.execute(request, recording.sink);
    const replacement = yield* second.nextChild;
    yield* replacement.reply("Done.");
    yield* Fiber.join(execution);
    yield* second.stop;
    assert.notStrictEqual(replacement.request.session.id, interrupted.request.session.id);
    assert.isTrue(replacement.request.trustsRepository);
  }).pipe(Effect.scoped),
);

// Catches a child that doesn't get the attempt's decision, also when it resumes after a restart, a
// session whose log doesn't tell why the repository's instructions are missing, and a transcript
// that doesn't have the decision for the run page.
for (const { name, trust, trusted, logged } of decisions)
  it.live(`gives each child session the decision of a ${name} attempt`, () =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      const base = coordinated(`coordinator/trust/${name}`);
      const request = AttemptRequest.make({
        ...base,
        spec: AttemptChannel.RunSpec.make({ ...base.spec, repositoryTrust: trust }),
      });
      const recording = recordingSink();
      const launched = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const launches: Array<ChildRequest> = [];
      const backend = launchingAfter((child, journal) =>
        Effect.gen(function* () {
          launches.push(child);
          if (Option.isNone(child.resume)) yield* journal.started(nativeSession(request));
          yield* Deferred.succeed(launched[launches.length - 1] ?? launched[0]!, undefined);
          return yield* Effect.never;
        }),
      );
      const lines: Array<unknown> = [];
      const recorder = Logger.make(({ message }) => {
        if (
          Array.isArray(message) &&
          message[0] === "Passing the attempt's repository trust to the child's harness"
        )
          lines.push(message[1]);
      });
      for (const started of launched) {
        const process = yield* orchestrator(sqliteJournal(database).pipe(coordinatorOver(backend)));
        yield* process
          .execute(request, recording.sink)
          .pipe(Effect.provide(Logger.layer([recorder])));
        yield* Deferred.await(started);
        yield* process.stop;
      }

      assert.deepStrictEqual(
        launches.map(({ trustsRepository }) => trustsRepository),
        [trusted, trusted],
      );
      const session = { attemptId: request.spec.attemptId, harness: "claude", ...logged };
      assert.deepStrictEqual(
        lines,
        launches.map(({ session: { id }, resume }) => ({
          ...session,
          sessionId: id,
          resumed: Option.isSome(resume),
        })),
      );
      const started = recording
        .outbound()
        .flatMap(({ payload }) => (payload._tag === "Started" ? [payload.repositoryTrust] : []));
      assert.deepStrictEqual(started, [trust]);
    }).pipe(Effect.scoped),
  );
