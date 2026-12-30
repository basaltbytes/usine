import { assert, it } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import { jsonKey } from "@usine/core/json-key";
import { Operator, RetryAgentLimitedError } from "@usine/orchestrator/operator";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { apiRoutes } from "../src/http.ts";
import { apiCatalogs } from "./streams.ts";

// Catches a refused edit that answers as a server failure, or without the sentence that both apps show.
it.live("answers an edited retry with a limited agent with 409 and what to do instead", () =>
  Effect.gen(function* () {
    const operator = Layer.mock(Operator)({
      editAndRetry: (runId, { agent }) =>
        Effect.fail(
          RetryAgentLimitedError.make({ runId, openedWith: AgentName.make("dev"), agent }),
        ),
    });
    const app = HttpRouter.toWebHandler(
      apiRoutes.pipe(Layer.provide(apiCatalogs), HttpRouter.provideRequest(operator)),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(app.dispose));
    const refused = yield* Effect.promise(() =>
      app.handler(
        new Request("http://localhost/api/runs/run-1/edit-and-retry", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: jsonKey({ task: "Look again", agent: "second" }),
        }),
      ),
    );
    const body = yield* Effect.promise(() => refused.json());
    assert.strictEqual(refused.status, 409);
    assert.deepStrictEqual(body, {
      code: "run.retry_agent_limited",
      data: { runId: "run-1", openedWith: "dev", agent: "second" },
      message:
        "This run opened with agent dev, and its retry can't use agent second, because one of them is limited to some workers. Retry with agent dev, or make second the loop's agent for new runs.",
    });
  }).pipe(Effect.scoped),
);
