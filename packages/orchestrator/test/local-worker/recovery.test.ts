// @module-tag git
import { harnessesLive } from "@usine/agents/harness/node";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import { SalvageRef } from "@usine/core/attempt/salvage";
import { InstanceDirectory } from "@usine/core/instance";
import { OperatorLogin } from "@usine/core/operator";
import { RepositoryName } from "@usine/core/repository";
import { WorkerName, WriterAccount, WriterAccountId } from "@usine/core/worker";
import { Effect, FileSystem, Layer, Option, Result } from "effect";
import { CheckoutRequest, CodeHost, Executor, hostLoginLockLayer } from "@usine/executor";
import { layer } from "@usine/executor/local";
import { stubAttemptRuntime, StubStorage } from "@usine/durable/testing";
import {
  COMMENT,
  LATER_COMMENT,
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
import {
  WORKER as SSH_WORKER,
  aloneOnItem,
  fakeMachine,
  request as sshRequest,
  runtime as sshRuntime,
  writesCredential,
} from "../../../executor/test/ssh/support.ts";
import { gitHubCodeHostLayer } from "../../src/credentials.ts";
import { testPersonalIdentity } from "../support/github-app.ts";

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

const credentials = Layer.succeed(CodeHost)({
  cloneUrl: (name) => `https://github.com/${name}.git`,
  webUrl: (name) => `https://github.com/${name}`,
  credential: () => Effect.die("Absent checkouts must not acquire credentials"),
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

describe("local credential sweep", () => {
  it.live("removes the Attempt credentials that an earlier process left when it starts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "usine-credential-sweep-" });
      const credentials = `${root}/.usine/credentials`;
      // A crashed process left an Attempt's credential folder, with a token that may not expire.
      yield* fs.makeDirectory(`${credentials}/attempt-left`, { recursive: true });
      yield* fs.writeFileString(`${credentials}/attempt-left/token`, "gho_left-by-a-crash");
      yield* fs.makeDirectory(`${root}/.usine/workers`, { recursive: true });
      yield* Executor.pipe(Effect.provide(executorLayer(root, fs)));
      const left = yield* fs.readDirectory(credentials);
      assert.deepStrictEqual(left, []);
      const workers = yield* fs.exists(`${root}/.usine/workers`);
      assert.isTrue(workers);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  );
});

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
  const operator = WriterAccount.make({
    login: OperatorLogin.make("octocat"),
    id: WriterAccountId.make(583231),
  });
  const operatorRequest = CheckoutRequest.make({
    ...request,
    writerLogin: Option.some(operator.login),
    commitAuthor: operator,
  });

  it.live(
    "gives the operator's token to the comment harvest of an open Attempt on a local Worker whose parent failed",
    () =>
      withStand((stand) =>
        Effect.gen(function* () {
          const storage = new StubStorage();
          yield* stopMidAttempt(stand, storage, operatorRequest);
          // The operator's own comment has no Agent signature, so it stays out.
          yield* postSignedComments(stand, "octocat");
          const personal = testPersonalIdentity();
          const harvested = yield* inProcess(
            stand,
            {
              storage,
              runtime: parentFailed,
              credentials: gitHubCodeHostLayer.pipe(Layer.provide(personal.layer)),
            },
            ({ lifecycle, placeFor }) =>
              Effect.gen(function* () {
                const { comments, sink } = recoverySink();
                yield* lifecycle.recover(
                  recovery(),
                  sink,
                  Effect.succeed(operator),
                  located(placeFor(operatorRequest)),
                );
                return comments;
              }),
          );
          assert.deepStrictEqual(harvested, [
            `issue-comment ${COMMENT}`,
            `issue-comment ${LATER_COMMENT}`,
          ]);
          assert.deepStrictEqual(personal.requests, ["/user", "/repos/acme/demo"]);
          // gh and git in the harvest authenticate as the operator.
          const listing = stand.spawned.filter(({ command }) => command === "gh").at(-1);
          assert.strictEqual(listing?.environment["USINE_GITHUB_USERNAME"], "octocat");
        }),
      ),
  );

  it.effect(
    "refuses the operator's token to the salvage of a crashed Attempt on an SSH Worker",
    () => {
      const machine = fakeMachine();
      machine.state.cacheExists = true;
      machine.state.salvage = "dirty";
      const personal = testPersonalIdentity();
      const credentials = {
        minted: [],
        permissions: [],
        workers: [],
        layer: gitHubCodeHostLayer.pipe(Layer.provide(personal.layer)),
      };
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const failure = yield* executor
          .recover(
            {
              attemptId: sshRequest.attemptId,
              repository: sshRequest.repository,
              worker: SSH_WORKER,
              ref: sshRequest.salvageRef,
              permissions: "write",
              succeeded: false,
              open: false,
              rejected: Option.none(),
            },
            { salvage: () => Effect.void, comments: () => Effect.void, windows: aloneOnItem() },
            Effect.succeed(operator),
          )
          .pipe(Effect.flip);
        assert.strictEqual(failure._tag, "CredentialUnavailableError");
        if (failure._tag === "CredentialUnavailableError") {
          assert.strictEqual(failure.reason, "refused");
          assert.include(failure.message, `worker ${SSH_WORKER} is ssh`);
        }
        assert.isFalse(machine.state.calls.some(({ line }) => writesCredential(line)));
        assert.strictEqual(machine.state.credentials.size, 0);
        assert.deepStrictEqual(personal.requests, ["/user"]);
      }).pipe(Effect.scoped, Effect.provide(sshRuntime(machine, credentials)));
    },
  );
});
