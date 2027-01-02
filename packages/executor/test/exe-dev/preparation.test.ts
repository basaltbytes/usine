import { assert, describe, it } from "@effect/vitest";

import { AttemptId } from "@usine/core/attempt";

import {
  type AttemptSalvage,
  type RecoveredLeftovers,
  SalvageRef,
} from "@usine/core/attempt/salvage";
import { repositoryTrust } from "@usine/core/attempt/trust";
import { LoopName } from "@usine/core/loop";
import { WorkerName } from "@usine/core/worker";
import { CheckoutRequest, Executor } from "../../src/executor.ts";

import { TestClock } from "effect/testing";
import { Cause, Effect, Exit, Fiber, Option, Scope } from "effect";

import {
  aloneOnItem,
  ATTEMPT_ID,
  WORKER,
  TEST_AGENT,
  fakeSsh,
  remoteLine,
  request,
  runtime,
} from "./support.ts";

describe("exe.dev preparation", () => {
  it.effect(
    "refuses a read Loop's Attempt before attaching the integration, which cannot grant read-only access",
    () => {
      const ssh = fakeSsh();
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const failure = yield* executor
          .prepare(
            CheckoutRequest.make({
              ...request,
              loop: LoopName.make("review-pr"),
              permissions: "read",
            }),
          )
          .pipe(Effect.flip);
        assert(failure._tag === "WorkerCapabilityError");
        assert.strictEqual(failure.worker, WORKER);
        assert.strictEqual(failure.capability, "credentials");
        assert.include(failure.message, "remote-one");
        assert.include(failure.message, "review-pr");
        assert.include(failure.message, "read-only");
        const commandLine = ssh.state.commands.map(({ args }) => args.join(" ")).join("\n");
        assert.notInclude(commandLine, "integrations attach");
        assert.notInclude(commandLine, "'clone'");
      }).pipe(Effect.scoped, Effect.provide(runtime(ssh.layer)));
    },
  );

  it.effect("renews grants beyond their original lifetime and stops renewal after release", () => {
    const ssh = fakeSsh();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const prepared = yield* executor.prepare(request);
      yield* TestClock.adjust("3 hours");
      assert(ssh.state.commands.filter(({ args }) => args.includes("attach")).length > 3);
      yield* prepared.launch({
        append: () => Effect.void,
        salvage: () => Effect.void,
        comments: () => Effect.void,
        outOfMemory: () => Effect.void,
        transcript: Effect.succeed([]),
        windows: aloneOnItem(),
      });
      const released = ssh.state.commands.length;
      yield* TestClock.adjust("2 hours");
      assert.strictEqual(ssh.state.commands.length, released);
      assert.strictEqual(
        ssh.state.commands.filter(({ args }) => args.includes("detach")).length,
        1,
      );
    }).pipe(Effect.scoped, Effect.provide(runtime(ssh.layer)));
  });

  it.effect("retries a failed grant renewal every minute instead of at the next half-life", () => {
    const ssh = fakeSsh();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.prepare(request);
      const attaches = () =>
        ssh.state.commands.filter(({ args }) => args.includes("attach")).length;
      assert.strictEqual(attaches(), 1);
      ssh.state.failAttach = true;
      // The first renewal is due at half the 65-minute grant.
      yield* TestClock.adjust("33 minutes");
      const failed = attaches();
      assert(failed >= 2, "the half-life renewal never ran");
      ssh.state.failAttach = false;
      yield* TestClock.adjust("2 minutes");
      assert(attaches() > failed, "a failed renewal must be retried within minutes");
    }).pipe(Effect.scoped, Effect.provide(runtime(ssh.layer)));
  });

  it.effect("reconciles Attempts that left no checkout from one listing of their Worker", () => {
    const ssh = fakeSsh();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const recorded: Array<AttemptSalvage> = [];
      const leftovers: Array<RecoveredLeftovers> = [];
      // Reconciliation runs for every Attempt, succeeded or not.
      for (const [index, succeeded] of [true, false, true, true].entries()) {
        const found = yield* executor.recover(
          {
            attemptId: AttemptId.make(`finished-run/execute/${index + 1}`),
            repository: request.repository,
            worker: WORKER,
            ref: SalvageRef.make(`usine/salvage/finished-run/${index + 1}`),
            permissions: "write",
            succeeded,
            open: false,
            rejected: Option.none(),
          },
          {
            salvage: (salvage) => Effect.sync(() => void recorded.push(salvage)),
            comments: () => Effect.void,
            windows: aloneOnItem(),
          },
          Effect.die("An Attempt without a checkout has no salvage to commit"),
        );
        leftovers.push(found);
      }
      const remote = ssh.state.commands.map(remoteLine);
      // Nothing of these Attempts is left on the Worker's long-lived machine.
      assert.deepStrictEqual(leftovers, ["gone", "gone", "gone", "gone"]);
      assert.strictEqual(recorded.length, 0);
      assert.strictEqual(remote.filter((line) => line.startsWith("exec 'find' ")).length, 1);
      assert(!remote.some((line) => line.startsWith("exec 'test' ")));
      assert(!remote.some((line) => line.startsWith("exec 'sh' '-c'")));
      assert(!remote.some((line) => line.startsWith("exec 'git' ")));
      // The Worker is resolved once, not once per Attempt.
      assert.strictEqual(
        ssh.state.commands.filter(({ args }) => args.includes("exe.dev") && args.includes("ls"))
          .length,
        1,
      );
    }).pipe(Effect.scoped, Effect.provide(runtime(ssh.layer)));
  });

  it.effect("fails every Attempt of a Worker that is gone after one lookup", () => {
    const ssh = fakeSsh();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      for (const index of [1, 2, 3]) {
        const exit = yield* executor
          .recover(
            {
              attemptId: AttemptId.make(`orphaned-run/execute/${index}`),
              repository: request.repository,
              worker: WorkerName.make("decommissioned"),
              ref: SalvageRef.make(`usine/salvage/orphaned-run/${index}`),
              permissions: "write",
              succeeded: index !== 2,
              open: false,
              rejected: Option.none(),
            },
            {
              salvage: () => Effect.void,
              comments: () => Effect.void,
              windows: aloneOnItem(),
            },
            Effect.die("An Attempt on a Worker that is gone has no salvage to commit"),
          )
          .pipe(Effect.exit);
        assert(Exit.isFailure(exit));
        assert(Cause.pretty(exit.cause).includes('exe.dev has no VM named "decommissioned"'));
      }
      assert.strictEqual(ssh.state.commands.length, 1);
    }).pipe(Effect.scoped, Effect.provide(runtime(ssh.layer)));
  });

  it.effect("contains an invalid sweep boundary without touching it or blocking prepare", () => {
    const ssh = fakeSsh("invalid-path");
    return Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
      const trust = Option.some(repositoryTrust("members", "repository"));
      // The sweep failure doesn't block prepare, and the path outside the Worker root isn't touched.
      const prepared = yield* executor.prepare(
        CheckoutRequest.make({
          ...request,
          requiresCi: true,
          maxBackgroundWaitMinutes: Option.some(9),
          maxReattachMinutes: Option.some(20),
          allowUsageCredits: true,
          repositoryTrust: trust,
        }),
      );
      assert.strictEqual(prepared.workspace.spec.attemptId, ATTEMPT_ID);
      assert.deepStrictEqual(prepared.workspace.spec.payload, request.payload);
      assert.deepStrictEqual(prepared.workspace.spec.agent, request.agent);
      assert.isTrue(prepared.workspace.spec.requiresCi);
      assert.deepStrictEqual(prepared.workspace.spec.maxBackgroundWaitMinutes, Option.some(9));
      assert.deepStrictEqual(prepared.workspace.spec.maxReattachMinutes, Option.some(20));
      assert.isTrue(prepared.workspace.spec.allowUsageCredits);
      assert.deepStrictEqual(prepared.workspace.spec.repositoryTrust, trust);
      const commandLine = ssh.state.commands.map(({ args }) => args.join(" ")).join("\n");
      assert(!commandLine.includes("/tmp/not-a-worker-child"));
      assert(commandLine.includes("integrations attach"));
    }).pipe(Effect.scoped, Effect.provide(runtime(ssh.layer)));
  });

  it.effect("keeps a sibling's grant when worktree cleanup fails", () => {
    const ssh = fakeSsh();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
      const firstScope = yield* Scope.make();
      const secondScope = yield* Scope.make();
      const prepared = yield* executor.prepare(request).pipe(Scope.provide(firstScope));
      yield* executor
        .prepare(
          CheckoutRequest.make({
            ...request,
            attemptId: AttemptId.make("remote-run/execute/2"),
          }),
        )
        .pipe(Scope.provide(secondScope));
      ssh.state.failWorktreeRm = true;
      yield* prepared.launch({
        append: () => Effect.void,
        salvage: () => Effect.void,
        comments: () => Effect.void,
        outOfMemory: () => Effect.void,
        transcript: Effect.succeed([]),
        windows: aloneOnItem(),
      });
      const detaches = () =>
        ssh.state.commands.filter(({ args }) => args.includes("detach")).length;
      yield* Scope.close(firstScope, Exit.void);
      assert.strictEqual(detaches(), 0);
      yield* Scope.close(secondScope, Exit.void);
      assert.strictEqual(detaches(), 1);
    }).pipe(Effect.scoped, Effect.provide(runtime(ssh.layer)));
  });

  it.effect("does not release a sibling's grant when canceled while waiting for its clone", () => {
    const ssh = fakeSsh();
    ssh.state.hangPreparation = "clone";
    return Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
      const first = yield* executor.prepare(request).pipe(Effect.scoped, Effect.forkChild);
      while (!ssh.state.commands.some((command) => remoteLine(command).includes("'clone'"))) {
        yield* Effect.yieldNow;
      }
      const waiting = yield* executor
        .prepare(
          CheckoutRequest.make({
            ...request,
            attemptId: AttemptId.make("remote-run/execute/2"),
          }),
        )
        .pipe(Effect.scoped, Effect.forkChild);
      // Lets the second prepare wait on the held repository lock.
      for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
      yield* executor.cancel(AttemptId.make("remote-run/execute/2"), "cancel");
      const exit = yield* Fiber.await(waiting);
      assert(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause));
      assert.strictEqual(
        ssh.state.commands.filter(({ args }) => args.includes("detach")).length,
        0,
      );
      yield* Fiber.interrupt(first);
      assert.strictEqual(
        ssh.state.commands.filter(({ args }) => args.includes("detach")).length,
        1,
      );
    }).pipe(Effect.scoped, Effect.provide(runtime(ssh.layer)));
  });

  it.effect("refreshes a shared grant for each Attempt and detaches after the last cleanup", () => {
    const ssh = fakeSsh();
    const secondRequest = CheckoutRequest.make({
      ...request,
      attemptId: AttemptId.make("remote-run/execute/2"),
    });
    return Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
      const first = yield* Scope.make();
      const second = yield* Scope.make();
      yield* executor.prepare(request).pipe(Scope.provide(first));
      yield* executor.prepare(secondRequest).pipe(Scope.provide(second));
      const matchingCommands = (subcommand: string) =>
        ssh.state.commands.filter(
          ({ args }) => args.includes("integrations") && args.includes(subcommand),
        );
      assert.strictEqual(matchingCommands("attach").length, 2);
      yield* Scope.close(first, Exit.void);
      assert.strictEqual(matchingCommands("detach").length, 0);
      yield* Scope.close(second, Exit.void);
      assert.strictEqual(matchingCommands("detach").length, 1);
    }).pipe(Effect.scoped, Effect.provide(runtime(ssh.layer)));
  });

  it.effect("does not detach a live sibling after an ambiguous grant refresh failure", () => {
    const ssh = fakeSsh();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
      const owner = yield* Scope.make();
      yield* executor.prepare(request).pipe(Scope.provide(owner));
      ssh.state.failAttach = true;
      const error = yield* executor
        .prepare(
          CheckoutRequest.make({
            ...request,
            attemptId: AttemptId.make("remote-run/execute/2"),
          }),
        )
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "CredentialUnavailableError");
      assert.strictEqual(
        ssh.state.commands.filter(({ args }) => args.includes("detach")).length,
        0,
      );
      yield* Scope.close(owner, Exit.void);
      assert.strictEqual(
        ssh.state.commands.filter(({ args }) => args.includes("detach")).length,
        1,
      );
    }).pipe(Effect.scoped, Effect.provide(runtime(ssh.layer)));
  });
});
