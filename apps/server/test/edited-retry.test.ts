import { assert, it } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import { jsonKey } from "@usine/core/json-key";
import { LoopName } from "@usine/core/loop";
import { WorkerName } from "@usine/core/worker";
import {
  AgentWorkersDisjointError,
  Operator,
  RetryAgentLimitedError,
} from "@usine/orchestrator/operator";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { apiRoutes } from "../src/http.ts";
import { apiCatalogs } from "./streams.ts";

/** Returns the status and the body of the answer of `operator` to an edit that names the agent second. */
const answerTo = (operator: Partial<Operator["Service"]>, action: "edit-and-retry" | "run-again") =>
  Effect.gen(function* () {
    const app = HttpRouter.toWebHandler(
      apiRoutes.pipe(
        Layer.provide(apiCatalogs),
        HttpRouter.provideRequest(Layer.mock(Operator)(operator)),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(app.dispose));
    const refused = yield* Effect.promise(() =>
      app.handler(
        new Request(`http://localhost/api/runs/run-1/${action}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: jsonKey({ task: "Look again", agent: "second" }),
        }),
      ),
    );
    const body = yield* Effect.promise(() => refused.json());
    return { status: refused.status, body };
  }).pipe(Effect.scoped);

// Catches a refused edit that answers as a server failure, or without the sentence that both apps show.
it.live("answers an edited retry with a limited agent with 409 and what to do instead", () =>
  Effect.gen(function* () {
    const { status, body } = yield* answerTo(
      {
        editAndRetry: (runId, { agent }) =>
          Effect.fail(
            RetryAgentLimitedError.make({ runId, openedWith: AgentName.make("dev"), agent }),
          ),
      },
      "edit-and-retry",
    );
    assert.strictEqual(status, 409);
    assert.deepStrictEqual(body, {
      code: "run.retry_agent_limited",
      data: { runId: "run-1", openedWith: "dev", agent: "second" },
      message:
        "This run opened with agent dev, and its retry can't use agent second, because one of them is limited to some workers. Retry with agent dev, or make second the loop's agent for new runs.",
    });
  }),
);

// Catches a refused run again that answers as a server failure, or without both lists of workers.
it.live("answers a run again whose agent and loop share no worker with 409 and both lists", () =>
  Effect.gen(function* () {
    const { status, body } = yield* answerTo(
      {
        runAgain: (runId, { agent }) =>
          Effect.fail(
            AgentWorkersDisjointError.make({
              runId,
              loop: LoopName.make("app/work"),
              loopWorkers: [WorkerName.make("worker-a"), WorkerName.make("worker-b")],
              agent,
              agentWorkers: [WorkerName.make("worker-c")],
            }),
          ),
      },
      "run-again",
    );
    assert.strictEqual(status, 409);
    assert.deepStrictEqual(body, {
      code: "run.agent_workers_disjoint",
      data: {
        runId: "run-1",
        loop: "app/work",
        loopWorkers: "worker-a, worker-b",
        agent: "second",
        agentWorkers: "worker-c",
      },
      message:
        "Agent second can't run loop app/work, because they have no worker in common. The agent is limited to worker-c, and the loop to worker-a, worker-b. Choose an agent that can use a worker of the loop, or change the workers of the agent or the loop.",
    });
  }),
);
