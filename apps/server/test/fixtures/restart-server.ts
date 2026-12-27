// The part of `usine up` that runs Attempts, for the restart tests: the shutdown, the engine, the
// SSH executor, and the coordinator are those of the server, over the instance and the plan
// (`plan.json`) in its working directory. GitHub, the triggers, and the harness are stand-ins. Its
// argument is the number of this start. The first start submits a Run. Each start writes
// `ready-<start>` once the agent is where the plan interrupts it, and the last one `result.json`
// once the Run ends.
import { NodeCrypto, NodeRuntime, NodeServices } from "@effect/platform-node";
import { harnessesLive } from "@usine/agents/harness/node";
import { UsineConfig } from "@usine/config/factory";
import type { AgentSessionEvent } from "@usine/core/agent/session";
import { RunId } from "@usine/core/run";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { InstanceDirectory, InstanceId } from "@usine/core/instance";
import { layer as durableLayer } from "@usine/durable/live";
import { LoopEffects } from "@usine/engine/effects";
import { RunEngine, RunEngineShutdown } from "@usine/engine/engine";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { TranscriptAllQuery } from "@usine/engine/transcript";
import { CodeHost, CredentialUnavailableError, hostLoginLockLayer } from "@usine/executor";
import { AppId } from "@usine/github/github-app";
import {
  Context,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Schedule,
  Schema,
} from "effect";
import {
  submission,
  TOKEN,
  workerCredential,
} from "../../../../packages/orchestrator/test/local-worker/support.ts";
import { fixedConfigLayer } from "../../../../packages/orchestrator/test/support/current-instance.ts";
import { testAppLayer } from "../../../../packages/orchestrator/test/support/github-app.ts";
import { alwaysHoldsLayer } from "../../../../packages/orchestrator/test/support/polling.ts";
import { catalogPools } from "../../../../packages/orchestrator/test/support/pools.ts";
import { schedulerTestLayer } from "../../../../packages/orchestrator/test/support/sources.ts";
import { workerEngineLayer } from "../../../../packages/orchestrator/src/worker-engine.ts";
import { WorkerStatus } from "../../../../packages/orchestrator/src/worker-status.ts";
import { withGracefulShutdown } from "../../src/shutdown.ts";
import { type RestartPhase, RestartPlan, RestartResult } from "../support/restart.ts";

const directory = InstanceDirectory.make(process.cwd());
const start = Number(process.argv[2]);

const configuration = Schema.decodeEffect(UsineConfig)({
  version: 1,
  repos: [{ name: "acme/demo" }],
  workers: [
    {
      name: "machine",
      kind: "ssh",
      destination: "usine@machine",
      root: `${directory}/worker`,
      max_concurrent_attempts: 1,
      min_free_disk_gib: 0,
    },
  ],
});

const readPlan = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString("plan.json");
  return yield* Schema.decodeEffect(Schema.fromJsonString(RestartPlan))(text);
});

const runtime = (
  config: UsineConfig,
  { tokenFailures }: RestartPlan,
  shutdown: Deferred.Deferred<void>,
) => {
  const database = localSqliteLayer(directory);
  const credential = workerCredential(Redacted.make(TOKEN));
  let unanswered = start === 1 ? 0 : tokenFailures;
  return workerEngineLayer(
    directory,
    InstanceId.make("0b4e7f3c-5a2d-4c1e-9f6b-8d7a2e1c3b4f"),
    config,
    [],
    Option.some(AppId.make(4242)),
    database,
  ).pipe(
    Layer.provide(catalogPools),
    Layer.provide(
      Layer.succeed(CodeHost)({
        cloneUrl: () => `file://${directory}/origin.git`,
        webUrl: (name) => `https://github.com/${name}`,
        credential: (repository) =>
          Effect.suspend(() => {
            if (unanswered === 0) return Effect.succeed(credential);
            const message = `GitHub didn't answer; ${unanswered} more to come`;
            unanswered -= 1;
            return CredentialUnavailableError.make({
              repository,
              reason: "unreachable",
              message,
              cause: new Error(message),
            });
          }),
      }),
    ),
    Layer.provide(schedulerTestLayer),
    Layer.provide(
      durableLayer.pipe(
        Layer.provideMerge(harnessesLive),
        Layer.provideMerge(hostLoginLockLayer),
        Layer.provide(database),
      ),
    ),
    Layer.provide(alwaysHoldsLayer),
    Layer.provide(LoopEffects.none),
    Layer.provide(fixedConfigLayer(config)),
    Layer.provide(testAppLayer),
    Layer.provide(Layer.succeed(RunEngineShutdown, shutdown)),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
};

const POLL = "20 millis";

/** Whether the first session of the plan's `phase` is where the server's stop interrupts it. */
const reached = (phase: RestartPhase, events: ReadonlyArray<AgentSessionEvent>): boolean => {
  const has = (tag: AgentSessionEvent["_tag"]) => events.some(({ _tag }) => _tag === tag);
  switch (phase) {
    case "a model turn":
      return has("TextOutput");
    case "a foreground command":
      return has("ToolStarted");
    case "a background command":
      return has("AnswerWaiting");
    case "between turns":
      return has("SessionIdle");
  }
};

/** Runs the plan's Attempt until the Run ends. Reports each point where the test stops the server. */
const followPlan = Effect.fn("RestartFixture.followPlan")(function* (
  { phase, restarts }: RestartPlan,
  engine: RunEngine["Service"],
  { reconnecting }: Pick<WorkerStatus["Service"], "reconnecting">,
) {
  yield* Effect.annotateCurrentSpan({ start });
  const fs = yield* FileSystem.FileSystem;
  if (start === 1) {
    const accepted = yield* engine.submit(submission(1));
    if (accepted._tag !== "Claimed")
      return yield* Effect.die(new Error(`The Run was not claimed: ${accepted._tag}`));
    yield* fs.writeFileString("run", accepted.runId);
  }
  const runId = yield* fs.readFileString("run").pipe(Effect.map((id) => RunId.make(id)));

  const events = Effect.gen(function* () {
    const { run, attempts } = yield* engine.inspect(runId);
    if (run.state._tag === "Failed")
      return yield* Effect.die(
        new Error("The Run failed", { cause: attempts.map(({ outcome }) => outcome) }),
      );
    const attemptId = attempts.at(-1)?.id;
    if (attemptId === undefined) return [];
    const transcript = yield* engine.transcript(TranscriptAllQuery.make({ attemptId }));
    return transcript.flatMap(({ envelope: { payload } }) =>
      payload._tag === "SessionEvent" ? [payload.event] : [],
    );
  });
  const until = (holds: (seen: ReadonlyArray<AgentSessionEvent>) => boolean) =>
    events.pipe(Effect.repeat({ until: holds, schedule: Schedule.spaced(POLL) }));
  const act = Effect.fn("RestartFixture.act")(function* (action: AttemptChannel.OperatorAction) {
    yield* Effect.annotateCurrentSpan({ action: action._tag });
    const { attempts } = yield* engine.inspect(runId);
    const attemptId = attempts.at(-1)?.id;
    if (attemptId === undefined) return yield* Effect.die(new Error("The Run has no Attempt"));
    yield* engine.intervene(
      runId,
      attemptId,
      AttemptChannel.Intervention.make({
        operator: "Operator",
        target: AttemptChannel.ParentTarget.make(),
        action,
      }),
    );
  });
  const marked = (seen: ReadonlyArray<AgentSessionEvent>) =>
    seen.filter((event) => event._tag === "SessionStarted" && event.serverRestarted === true)
      .length;

  const reconnectErrors: Array<string> = [];
  const watchReconnecting = reconnecting.pipe(
    Effect.tap((runs) =>
      Effect.sync(() => {
        for (const { error } of runs)
          if (reconnectErrors.at(-1) !== error) reconnectErrors.push(error);
      }),
    ),
    Effect.repeat(Schedule.spaced(POLL)),
  );
  let reconnectingOnceResumed = false;

  if (start === 1) {
    if (phase === "between turns") {
      yield* until((seen) => seen.some(({ _tag }) => _tag === "TextOutput"));
      yield* act(AttemptChannel.OperatorMessage.make({ message: "Wait before you push." }));
    }
    yield* until((seen) => reached(phase, seen));
  } else {
    yield* until((seen) => marked(seen) === start - 1).pipe(Effect.raceFirst(watchReconnecting));
    const left = yield* reconnecting;
    reconnectingOnceResumed = left.length > 0;
    if (phase === "between turns") {
      yield* act(AttemptChannel.Steer.make({ message: "Push the work." }));
      yield* act(AttemptChannel.Release.make({}));
    }
  }
  if (start <= restarts) {
    // The resumed agent works again before the next restart.
    if (start > 1)
      yield* until((seen) => seen.filter((event) => event._tag === "TextOutput").length >= start);
    yield* fs.writeFileString(`ready-${start}`, "");
    return;
  }

  const ended = yield* engine.inspect(runId).pipe(
    Effect.repeat({
      until: ({ run }) => run.state._tag === "Succeeded" || run.state._tag === "Failed",
      schedule: Schedule.spaced(POLL),
    }),
  );
  const seen = yield* events;
  const result = yield* Schema.encodeEffect(Schema.fromJsonString(RestartResult))({
    state: ended.run.state._tag,
    attempts: ended.attempts.map(({ number, outcome }) => ({
      number,
      outcome: Option.match(outcome, { onNone: () => "open", onSome: ({ _tag }) => _tag }),
    })),
    restartsMarked: marked(seen),
    reconnectErrors,
    reconnectingOnceResumed,
  });
  yield* fs.writeFileString("result.json.tmp", result);
  yield* fs.rename("result.json.tmp", "result.json");
});

NodeRuntime.runMain(
  Effect.gen(function* () {
    const config = yield* configuration;
    const plan = yield* readPlan;
    const shutdown = yield* Deferred.make<void>();
    return yield* withGracefulShutdown(
      Effect.gen(function* () {
        const services = yield* Layer.build(runtime(config, plan, shutdown));
        const engine = Context.get(services, RunEngine);
        return {
          running: followPlan(plan, engine, Context.get(services, WorkerStatus)).pipe(
            Effect.andThen(Effect.never),
          ),
          handover: engine.handover(Effect.void),
        };
      }),
      shutdown,
      Effect.succeed(Duration.infinity),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
