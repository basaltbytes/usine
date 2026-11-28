import { harnessesLive } from "@usine/agents/harness/node";
import { CompletionCheck } from "@usine/engine/completion-check";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { safeSegment } from "@usine/core/repository";
import { sqliteAttemptJournalLayer } from "@usine/durable/coordinator/sqlite";
import { RunEngine } from "@usine/engine/engine";
import { backup as backupRuntimeStore, localSqliteLayer } from "@usine/engine/local-sqlite";
import { TranscriptAllQuery } from "@usine/engine/transcript";
import { hostLoginLockLayer, CredentialProvider, WorkerCredential } from "@usine/executor";
import {
  Clock,
  Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Ref,
  Scope,
} from "effect";
import { layer as durableTestingLayer, StubChildren } from "@usine/durable/testing";
import { layer as localLayer } from "../../src/local.ts";
import { fixedConfigLayer } from "../support/current-instance.ts";
import { testAppLayer } from "../support/github-app.ts";
import { alwaysHoldsLayer } from "../support/polling.ts";
import {
  LIVE_TEST_TIMEOUT,
  STATE_POLL_ATTEMPTS,
  config,
  credentialLayer,
  harnessReady,
  makeRemote,
  run,
  submission,
  TOKEN,
  waitFor,
} from "./support.ts";
import { catalogPools } from "../support/pools.ts";

/**
 * Returns the local composition over the event-driven coordinator with stub children. The
 * coordinator keeps its attempt journal in the runtime database, as in production, so a
 * composition built again on `instance` simulates an orchestrator restart.
 */
const durableRuntime = (
  instance: InstanceDirectory,
  remote: string,
  credentials: Layer.Layer<CredentialProvider> = credentialLayer,
) =>
  Effect.gen(function* () {
    const decodedValue7 = yield* config;
    const decodedValue8 = yield* config;
    const database = localSqliteLayer(instance);
    const durable = durableTestingLayer({
      journal: sqliteAttemptJournalLayer.pipe(Layer.provide(database)),
    });
    return localLayer(
      instance,
      decodedValue8,
      [],
      {
        repositoryUrl: () => remote,
        interruptGrace: "1 second",
        harnessReadiness: harnessReady,
      },
      database,
    ).pipe(
      Layer.provide(catalogPools),
      Layer.provide(harnessesLive),
      Layer.provide(MarcbachmannCelLayer),
      Layer.provide(credentials),
      Layer.provideMerge(durable),
      Layer.provide(hostLoginLockLayer),
      Layer.provide(alwaysHoldsLayer),
      Layer.provide(CompletionCheck.unverified),
      Layer.provide(fixedConfigLayer(decodedValue7)),
      Layer.provide(testAppLayer),
    );
  });

const commitInWorktree = (worktree: string, message: string) =>
  run(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      message,
    ],
    worktree,
  );

describe("local worker restart", () => {
  it.live(
    "reattaches an Attempt whose child was running when the orchestrator stopped",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "usine-durable-restart-",
        });
        const instance = InstanceDirectory.make(root);
        const remote = yield* makeRemote(root);

        const firstScope = yield* Scope.make();
        const firstRuntime = yield* durableRuntime(instance, remote);
        const firstContext = yield* Scope.provide(Layer.build(firstRuntime), firstScope);
        const first = Context.get(firstContext, RunEngine);
        const accepted = yield* first.submit(submission(2));
        assert(accepted._tag === "Claimed");
        // The child is running when the orchestrator stops.
        yield* Context.get(firstContext, StubChildren).next;
        const [attempt] = (yield* first.inspect(accepted.runId)).attempts;
        assert(attempt !== undefined);
        const worktree = `${root}/.usine/workers/local/attempts/${safeSegment(attempt.id)}`;
        yield* commitInWorktree(worktree, "Work before the restart");
        yield* Scope.close(firstScope, Exit.void);
        const currentExists = yield* fileSystem.exists(worktree);
        assert(currentExists, "the checkout must survive the restart");

        const secondScope = yield* Scope.make();
        const secondRuntime = yield* durableRuntime(instance, remote);
        const services = yield* Scope.provide(Layer.build(secondRuntime), secondScope);
        const second = Context.get(services, RunEngine);
        // The stopped child saved no session, so the reattached Attempt replaces it.
        const replacement = yield* Context.get(services, StubChildren).next;
        yield* replacement.reply("Finished after the restart");
        const finished = yield* waitFor(second, accepted.runId, "Succeeded");
        assert.deepStrictEqual(
          finished.attempts.map(({ id, number }) => [id, number]),
          [[attempt.id, 1]],
        );
        assert(Option.isSome(finished.step.result));
        assert.strictEqual(finished.step.result.value.message, "Finished after the restart");
        assert.deepStrictEqual(
          finished.step.result.value.facts.map((fact) =>
            fact._tag === "Commit" ? fact.summary : fact._tag,
          ),
          ["Work before the restart"],
        );
        const transcript = yield* second.transcript(
          TranscriptAllQuery.make({ attemptId: attempt.id }),
        );
        const outbound = transcript.filter(({ direction }) => direction === "outbound");
        assert.deepStrictEqual(
          outbound.map(({ envelope }) => envelope.sequence),
          outbound.map((_, index) => index + 1),
        );
        assert.strictEqual(outbound.at(-1)?.envelope.payload._tag, "Final");
        // Both children, before and after the restart, are in the same transcript.
        assert.strictEqual(
          outbound.filter(
            ({ envelope }) =>
              envelope.payload._tag === "SessionEvent" &&
              envelope.payload.event._tag === "SessionStarted" &&
              envelope.payload.event.session._tag === "ChildSession",
          ).length,
          2,
        );
        let leftover = yield* fileSystem.exists(worktree);
        for (let poll = 0; leftover && poll < STATE_POLL_ATTEMPTS; poll += 1) {
          yield* Effect.sleep("10 millis");
          leftover = yield* fileSystem.exists(worktree);
        }
        assert(!leftover, "the reattached Attempt releases its checkout when it ends");
        yield* Scope.close(secondScope, Exit.void);
      }).pipe(Effect.provide(NodeServices.layer)),
    LIVE_TEST_TIMEOUT,
  );

  it.live(
    "restores the runtime store from an online backup and reattaches the Attempt that was live",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usine-backup-restore-" });
        const instance = InstanceDirectory.make(root);
        const remote = yield* makeRemote(root);
        const stores = `${root}/.usine`;
        const backups = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usine-backups-" });

        const firstScope = yield* Scope.make();
        const firstRuntime = yield* durableRuntime(instance, remote);
        const firstContext = yield* Scope.provide(Layer.build(firstRuntime), firstScope);
        const first = Context.get(firstContext, RunEngine);
        const accepted = yield* first.submit(submission(4));
        assert(accepted._tag === "Claimed");
        yield* Context.get(firstContext, StubChildren).next;
        const [attempt] = (yield* first.inspect(accepted.runId)).attempts;
        assert(attempt !== undefined);
        // The runtime store holds the attempt journal, so its backup holds the live Attempt.
        yield* backupRuntimeStore(instance, `${backups}/backup.sqlite`);
        yield* Scope.close(firstScope, Exit.void);

        for (const suffix of ["", "-wal", "-shm"]) {
          yield* fileSystem.remove(`${stores}/runtime.sqlite${suffix}`, { force: true });
        }
        yield* fileSystem.copyFile(`${backups}/backup.sqlite`, `${stores}/runtime.sqlite`);

        const secondScope = yield* Scope.make();
        const secondRuntime = yield* durableRuntime(instance, remote);
        const services = yield* Scope.provide(Layer.build(secondRuntime), secondScope);
        const second = Context.get(services, RunEngine);
        const replacement = yield* Context.get(services, StubChildren).next;
        yield* replacement.reply("Finished after the restore");
        const finished = yield* waitFor(second, accepted.runId, "Succeeded");
        assert.deepStrictEqual(
          finished.attempts.map(({ id, number }) => [id, number]),
          [[attempt.id, 1]],
        );
        assert(Option.isSome(finished.step.result));
        assert.strictEqual(finished.step.result.value.message, "Finished after the restore");
        yield* Scope.close(secondScope, Exit.void);
      }).pipe(Effect.provide(NodeServices.layer)),
    LIVE_TEST_TIMEOUT,
  );

  it.live(
    "finishes an Attempt that reported before the stop with its stored report, without running it again",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "usine-durable-harvest-",
        });
        const instance = InstanceDirectory.make(root);
        const remote = yield* makeRemote(root);
        // Credentials close to expiry renew before every harvesting command; once the child has
        // replied, the first renewal blocks the harvest until the process stops.
        const holdRenewals = yield* Ref.make(false);
        const harvesting = yield* Deferred.make<void>();
        const holdingCredentials = Layer.succeed(CredentialProvider)({
          issue: () =>
            Effect.gen(function* () {
              if (yield* Ref.get(holdRenewals)) {
                yield* Deferred.succeed(harvesting, undefined);
                return yield* Effect.never;
              }

              return WorkerCredential.make({
                value: Redacted.make(TOKEN),
                expiresAt: DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 60000),
              });
            }),
        });

        const firstScope = yield* Scope.make();
        const firstRuntime = yield* durableRuntime(instance, remote, holdingCredentials);
        const firstContext = yield* Scope.provide(Layer.build(firstRuntime), firstScope);
        const first = Context.get(firstContext, RunEngine);
        const accepted = yield* first.submit(submission(3));
        assert(accepted._tag === "Claimed");
        const child = yield* Context.get(firstContext, StubChildren).next;
        const [attempt] = (yield* first.inspect(accepted.runId)).attempts;
        assert(attempt !== undefined);
        const worktree = `${root}/.usine/workers/local/attempts/${safeSegment(attempt.id)}`;
        yield* commitInWorktree(worktree, "Work before the stop");
        yield* Ref.set(holdRenewals, true);
        yield* child.reply("Finished before the stop");
        yield* Deferred.await(harvesting);
        const relayed = yield* first.transcript(TranscriptAllQuery.make({ attemptId: attempt.id }));
        assert.strictEqual(relayed.at(-1)?.envelope.payload._tag, "Final");
        yield* Scope.close(firstScope, Exit.void);
        const currentExists = yield* fileSystem.exists(worktree);
        assert(currentExists, "the unharvested checkout survives the stop");

        const secondScope = yield* Scope.make();
        const secondRuntime = yield* durableRuntime(instance, remote);
        const services = yield* Scope.provide(Layer.build(secondRuntime), secondScope);
        const second = Context.get(services, RunEngine);
        const finished = yield* waitFor(second, accepted.runId, "Succeeded");
        assert.deepStrictEqual(
          finished.attempts.map(({ id, number }) => [id, number]),
          [[attempt.id, 1]],
        );
        assert(Option.isSome(finished.step.result));
        assert.strictEqual(finished.step.result.value.message, "Finished before the stop");
        assert.deepStrictEqual(
          finished.step.result.value.facts.map((fact) =>
            fact._tag === "Commit" ? fact.summary : fact._tag,
          ),
          ["Work before the stop"],
        );
        const transcript = yield* second.transcript(
          TranscriptAllQuery.make({ attemptId: attempt.id }),
        );
        assert.strictEqual(
          transcript.filter(({ envelope }) => envelope.payload._tag === "Final").length,
          1,
        );
        yield* Scope.close(secondScope, Exit.void);
      }).pipe(Effect.provide(NodeServices.layer)),
    LIVE_TEST_TIMEOUT,
  );
});
