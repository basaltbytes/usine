import { assert, describe, it } from "@effect/vitest";
import { CHILD_KILL_SCRIPT, RemoteShell } from "@usine/agents/child-host";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessModels } from "@usine/core/agent/capability";
import { anthropic, openai } from "@usine/core/agent/provider";
import type { AttemptRequest } from "@usine/durable/attempt-runtime";
import { completes, type StubParent, StubStorage } from "@usine/durable/testing";
import { Deferred, Effect, Fiber, Option, Schema } from "effect";
import { CheckoutRequest, Executor } from "../../src/executor.ts";
import {
  ATTEMPT_ID,
  COMMIT_AUTHOR,
  SSH_ENVIRONMENT_ALLOWLIST,
  TEST_AGENT,
  WORKER,
  WORKTREE,
  fakeSsh,
  recording,
  remoteLine,
  request,
  runtime,
} from "./support.ts";

const KILL_CHILDREN = `exec 'sh' '-c' '${CHILD_KILL_SCRIPT.replaceAll("'", `'"'"'`)}' 'sh' '${WORKTREE}'`;

/** A parent that reports it started, then runs until its task is canceled or the process stops. */
const working =
  (started: Deferred.Deferred<void>): StubParent =>
  () =>
    Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));

/** Runs the Attempt in one orchestrator process and stops the process mid-Attempt. */
const stopMidAttempt = (
  ssh: ReturnType<typeof fakeSsh>,
  storage: StubStorage,
  checkout: CheckoutRequest = request,
) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
      const prepared = yield* executor.prepare(checkout);
      const launch = yield* prepared.launch(recording().sink).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(launch);
    }).pipe(Effect.scoped, Effect.provide(runtime(ssh.layer, working(started), storage)));
  });

describe("exe.dev launch", () => {
  it.effect(
    "runs the parent in this process with the VM as the child host, then harvests and cleans up over SSH",
    () => {
      const ssh = fakeSsh();
      const { transcript, sink } = recording();
      let given: AttemptRequest | undefined;
      const parent: StubParent = (context) => {
        given = context.request;
        return completes(context);
      };
      return Effect.gen(function* () {
        const executor = yield* Executor;
        assert.strictEqual(executor.kind, "exe.dev");
        yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
        const prepared = yield* executor.prepare(request);
        const result = yield* prepared.launch(sink);
        assert.strictEqual(result.result.message, `Completed: ${request.task}`);
        assert.deepStrictEqual(result.result.facts, []);
        assert.deepStrictEqual(transcript.at(0)?.[1].payload._tag, "Started");
        assert.deepStrictEqual(transcript.at(-1)?.[1].payload._tag, "Final");

        assert(given !== undefined);
        assert.strictEqual(given.cwd, WORKTREE);
        assert.deepStrictEqual(given.spec, prepared.workspace.spec);
        // exe.dev's integration pushes, but the factory App's bot authors and commits.
        assert.deepStrictEqual(given.environment, {
          GH_HOST: "github.int.exe.xyz",
          ENABLE_CLAUDEAI_MCP_SERVERS: "0",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          GIT_AUTHOR_NAME: COMMIT_AUTHOR.login,
          GIT_AUTHOR_EMAIL: COMMIT_AUTHOR.noreplyEmail,
          GIT_COMMITTER_NAME: COMMIT_AUTHOR.login,
          GIT_COMMITTER_EMAIL: COMMIT_AUTHOR.noreplyEmail,
        });
        assert(Schema.is(RemoteShell)(given.host));
        assert.strictEqual(given.host.destination, "remote-one.exe.xyz");
        assert.strictEqual(given.host.ssh.command, "ssh");
        assert.include(given.host.ssh.args, "BatchMode=yes");
        for (const name of Object.keys(given.host.sshEnvironment))
          assert(SSH_ENVIRONMENT_ALLOWLIST.has(name), `unexpected SSH environment key: ${name}`);

        const lines = ssh.state.commands.map(remoteLine);
        const harvest = `cd '${WORKTREE}' && export GH_HOST='github.int.exe.xyz' && exec 'git' 'log' '--reverse' '--format=%H %s' '${prepared.workspace.spec.baseCommit}..HEAD'`;
        assert.include(lines, harvest);
        const stop = lines.indexOf(KILL_CHILDREN);
        const remove = lines.findIndex((line) => line.includes("'worktree' 'remove'"));
        assert(stop > lines.indexOf(harvest), "children are stopped once the parent finished");
        assert(remove > stop, "the worktree is removed only after its children are stopped");

        const commandLines = ssh.state.commands.map(({ args }) => args.join(" "));
        assert(commandLines.some((line) => line.includes("integrations test usine-acme-demo")));
        assert(
          commandLines.some((line) =>
            line.includes("integrations attach usine-acme-demo vm:remote-one --for 65m"),
          ),
        );
        assert(
          commandLines.some((line) => line.includes("https://github.int.exe.xyz/acme/demo.git")),
        );
        assert(
          commandLines.some((line) => line.includes("'main;$(touch$IFS/tmp/usine-injected)'")),
        );
        assert(commandLines.some((line) => line.includes("integrations detach usine-acme-demo")));
        assert(
          !commandLines.some((line) => line.includes("attempts/abandoned-attempt")),
          "unknown crash leftovers must stay untouched",
        );
        assert(
          commandLines.some(
            (line) => line.includes("repos/acme_demo.git") && line.includes("worktree' 'prune"),
          ),
          "the first prepare must prune crash-leftover cache registrations",
        );
        for (const command of ssh.state.commands) {
          assert.strictEqual(command.options.extendEnv, false);
          for (const name of Object.keys(command.options.env ?? {})) {
            assert(SSH_ENVIRONMENT_ALLOWLIST.has(name), `unexpected SSH environment key: ${name}`);
          }
          if (command.args.includes("integrations")) assert(!command.args.includes("--json"));
          const separator = command.args.indexOf("--");
          if (separator >= 0) assert.strictEqual(command.args.slice(separator + 1).length, 1);
        }
        const live = yield* executor.isLive(ATTEMPT_ID);
        assert.isFalse(live);
      }).pipe(Effect.scoped, Effect.provide(runtime(ssh.layer, parent)));
    },
  );

  it.effect(
    "reattaches after a restart and takes over the VM checkout with fresh credentials",
    () => {
      const ssh = fakeSsh();
      const storage = new StubStorage();
      return Effect.gen(function* () {
        yield* stopMidAttempt(ssh, storage);
        const lines = ssh.state.commands.map(remoteLine);
        const stop = lines.indexOf(KILL_CHILDREN);
        assert(stop >= 0, "a stopping process still stops the Attempt's remote children");
        assert(
          !lines
            .slice(stop)
            .some((line) => line.includes("'worktree' 'remove'") || line.startsWith("exec 'rm'")),
          "the checkout stays on the VM for the reattachment",
        );

        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
          const live = yield* executor.isLive(ATTEMPT_ID);
          assert.isTrue(live);
          const before = ssh.state.commands.length;
          const prepared = yield* executor.prepare(
            CheckoutRequest.make({ ...request, reattach: true }),
          );
          const issued = ssh.state.commands.slice(before);
          const lines = issued.map(remoteLine);
          for (const fresh of ["'clone'", "'fetch'", "'worktree' 'add'"])
            assert(!lines.some((line) => line.includes(fresh)), `reattach must not run ${fresh}`);
          assert.include(lines, `exec 'test' '-d' '${WORKTREE}'`);
          assert.include(lines, KILL_CHILDREN);
          assert(issued.some(({ args }) => args.includes("attach")));
          assert.strictEqual(prepared.workspace.worktree, WORKTREE);
          yield* prepared.launch(recording().sink);
        }).pipe(Effect.scoped, Effect.provide(runtime(ssh.layer, completes, storage)));
      });
    },
  );

  it.effect(
    "checks the roster and its models on the VM and refuses login loss before preparation",
    () => {
      const ssh = fakeSsh();
      ssh.state.models = { claude: ["opus"], codex: ["gpt-5.6-sol"] };
      const decision = BrainSpec.make({
        harness: Harness.make("codex"),
        model: ModelId.make("gpt-5.6-sol"),
        options: { effort: Effort.make("low") },
      });
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const report = yield* executor.preflight(
          WORKER,
          [TEST_AGENT.brain, BrainSpec.make({ ...TEST_AGENT.brain })],
          1,
          "pull",
          [decision],
        );
        assert.deepStrictEqual(report.models, [
          HarnessModels.make({
            harness: TEST_AGENT.brain.harness,
            provider: anthropic.id,
            models: [ModelId.make("opus")],
          }),
          HarnessModels.make({
            harness: decision.harness,
            provider: openai.id,
            models: [decision.model],
          }),
        ]);
        assert.strictEqual(
          ssh.state.commands.filter(
            (command) => remoteLine(command) === "exec 'claude' '--version'",
          ).length,
          1,
        );
        // Codex lists no models this time.
        ssh.state.models = { claude: ["sonnet"] };
        ssh.state.failIntegration = true;
        const refused = yield* executor
          .preflight(WORKER, [TEST_AGENT.brain], 1, "pull", [decision])
          .pipe(Effect.flip);
        assert(refused._tag === "WorkerCapabilityError");
        assert.strictEqual(refused.capability, "credentials");
        assert(Option.isSome(refused.progress), "the harnesses finished their checks");
        assert.deepStrictEqual(refused.progress.value.passed, [TEST_AGENT.brain]);
        assert.deepStrictEqual(
          refused.progress.value.decisions,
          [decision],
          "the unread list of the decision's provider is out of date",
        );
        assert.deepStrictEqual(
          refused.progress.value.models.map(({ models }) => models.map(String)),
          [["sonnet"]],
        );
        ssh.state.claudeLoggedIn = false;
        const error = yield* executor.prepare(request).pipe(Effect.scoped, Effect.flip);
        assert(error._tag === "WorkerCapabilityError");
        assert.strictEqual(error.capability, "harness-login");
        assert(!ssh.state.commands.some((command) => command.args.includes("attach")));
      }).pipe(Effect.provide(runtime(ssh.layer)));
    },
  );
});
