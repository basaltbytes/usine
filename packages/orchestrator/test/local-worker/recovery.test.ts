import { harnessesLive } from "@usine/agents/harness/node";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { GitHubUserId } from "@usine/core/access";
import { AttemptId } from "@usine/core/attempt";
import { AgentFailure } from "@usine/core/attempt/failure";
import { SalvageRef } from "@usine/core/attempt/salvage";
import { InstanceDirectory } from "@usine/core/instance";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName } from "@usine/core/repository";
import { WorkerName } from "@usine/core/worker";
import { DateTime, Effect, Exit, FileSystem, Layer, Option, Redacted, Result } from "effect";
import { hostLoginLockLayer, CredentialProvider, Executor } from "@usine/executor";
import { layer } from "@usine/executor/local";
import { stubAttemptRuntime, StubStorage } from "@usine/durable/testing";
import { GitHubIdentity, PersonalWriter, RepositoryToken } from "@usine/github/identity";
import {
  inProcess,
  located,
  parentFailed,
  postSignedComments,
  recovery,
  recoverySink,
  request,
  stopMidAttempt,
  withStand,
} from "../../../executor/test/checkout/support.ts";
import { gitHubCredentialLayer } from "../../src/credentials.ts";

const attempt = (worker: string, number: number) => ({
  attemptId: AttemptId.make(`closed/run/${number}`),
  worker: WorkerName.make(worker),
  repository: RepositoryName.make("acme/demo"),
  ref: SalvageRef.make(`usine/salvage/closed/${number}`),
  permissions: "write" as const,
  succeeded: number % 2 === 0,
  open: false,
  rejected: Option.none(),
});

const ignored = {
  salvage: () => Effect.void,
  comments: () => Effect.void,
  windows: Effect.die("A closed Attempt's comments are never harvested"),
};

const credentials = Layer.succeed(CredentialProvider)({
  issue: () => Effect.die("Absent checkouts must not acquire credentials"),
});

const noSalvage = Effect.die("Absent checkouts have no salvage to commit");

const executorLayer = (root: string, fileSystem: FileSystem.FileSystem) =>
  layer({ instanceDirectory: InstanceDirectory.make(root) }).pipe(
    Layer.provide(harnessesLive),
    Layer.provide(credentials),
    Layer.provide(stubAttemptRuntime(new StubStorage())),
    Layer.provide(hostLoginLockLayer),
    Layer.provide(Layer.succeed(FileSystem.FileSystem)(fileSystem)),
  );

describe("local checkout reconciliation", () => {
  it.live("lists a Worker's attempts once without probing its historical checkouts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-history-" });
      const attempts = `${root}/.usine/workers/local/attempts`;
      yield* fs.makeDirectory(attempts, { recursive: true });
      // Unknown crash leftovers must remain available for durable recovery.
      yield* fs.makeDirectory(`${attempts}/unknown`);
      const reads: string[] = [];
      const probes: string[] = [];
      const observed = FileSystem.FileSystem.of({
        ...fs,
        readDirectory: (path) =>
          Effect.suspend(() => {
            reads.push(path);
            return fs.readDirectory(path);
          }),
        exists: (path) =>
          Effect.suspend(() => {
            probes.push(path);
            return fs.exists(path);
          }),
      });
      yield* Effect.gen(function* () {
        const executor = yield* Executor;
        yield* Effect.forEach(
          Array.from({ length: 1000 }, (_, index) => index),
          (index) =>
            executor.recover(
              attempt("local", index),
              {
                salvage: () => Effect.die("Unexpected salvage"),
                comments: () => Effect.die("Unexpected comments"),
                windows: Effect.die("Unexpected windows read"),
              },
              noSalvage,
            ),
          { concurrency: 8, discard: true },
        );
      }).pipe(Effect.provide(executorLayer(root, observed)));
      assert.strictEqual(reads.filter((path) => path === attempts).length, 1);
      assert.strictEqual(probes.filter((path) => path.startsWith(`${attempts}/`)).length, 0);
      const currentExists = yield* fs.exists(`${attempts}/unknown`);
      assert(currentExists);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  );

  it.live("remembers a failed listing, isolates Workers, and lists again after restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-list-failure-" });
      const worker = `${root}/.usine/workers/broken`;
      const attempts = `${worker}/attempts`;
      yield* fs.makeDirectory(worker, { recursive: true });
      yield* fs.writeFileString(attempts, "not a directory");
      let reads = 0;
      const observed = FileSystem.FileSystem.of({
        ...fs,
        readDirectory: (path) =>
          Effect.suspend(() => {
            if (path === attempts) reads += 1;
            return fs.readDirectory(path);
          }),
      });
      yield* Effect.gen(function* () {
        const executor = yield* Executor;
        const first = yield* Effect.result(
          executor.recover(attempt("broken", 1), ignored, noSalvage),
        );
        assert(Result.isFailure(first));
        assert.strictEqual(first.failure._tag, "ExecutorOperationError");
        yield* fs.remove(attempts);
        yield* fs.makeDirectory(attempts);
        const second = yield* Effect.result(
          executor.recover(attempt("broken", 2), ignored, noSalvage),
        );
        assert(Result.isFailure(second));
        yield* executor.recover(attempt("healthy", 3), ignored, noSalvage);
        assert.strictEqual(reads, 1);
      }).pipe(Effect.provide(executorLayer(root, observed)));
      yield* Effect.gen(function* () {
        const executor = yield* Executor;
        yield* executor.recover(attempt("broken", 1), ignored, noSalvage);
      }).pipe(Effect.provide(executorLayer(root, observed)));
      assert.strictEqual(reads, 2);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  );
});

describe("recovery with a personal identity", () => {
  it.live(
    "gives no token to the comment harvest of an open Attempt whose parent failed before the restart",
    () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage);
          yield* postSignedComments(stand);
          const requested: Array<RepositoryName> = [];
          const personal = Layer.mock(GitHubIdentity)({
            writer: Effect.succeed(
              PersonalWriter.make({
                account: { login: OperatorLogin.make("octocat"), id: GitHubUserId.make(583231) },
              }),
            ),
            repositoryToken: (repository) =>
              Effect.sync(() => {
                requested.push(repository);
                return RepositoryToken.make({
                  value: Redacted.make("gho_operator"),
                  expiresAt: DateTime.makeUnsafe(900_000),
                  username: "octocat",
                });
              }),
          });
          const refusal = AgentFailure.make({
            message: "Attempts don't run with a personal identity yet.",
          });
          yield* inProcess(
            stand,
            {
              storage,
              runtime: parentFailed,
              credentials: gitHubCredentialLayer.pipe(Layer.provide(personal)),
            },
            ({ lifecycle, placeFor }) =>
              Effect.gen(function* () {
                const { comments, salvaged, sink } = recoverySink();
                const exit = yield* lifecycle
                  .recover(recovery(), sink, Effect.fail(refusal), located(placeFor(request)))
                  .pipe(Effect.exit);
                assert(Exit.isFailure(exit));
                assert.deepStrictEqual(comments, []);
                assert.deepStrictEqual(salvaged, []);
              }),
          );
          assert.deepStrictEqual(requested, []);
        }),
      ),
  );
});
