import { assert, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import { ItemNumber } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { ActingMember, OperatorLogin } from "@usine/core/operator";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { StepOutputContext, StepOutputStore } from "@usine/engine/step-outputs";
import { Operator, OperatorObservation } from "@usine/orchestrator/operator";
import { Context, Effect, Layer, Option, Ref, type Schema } from "effect";
import { HttpRouter } from "effect/http";
import { RequestCredentialKind } from "../src/auth/http.ts";
import { apiRoutes } from "../src/http.ts";
import { fixedInstanceLayer } from "../../../packages/orchestrator/test/support/current-instance.ts";
import { catalogPools } from "../../../packages/orchestrator/test/support/pools.ts";
import { succeededStepOutputs } from "../../../packages/orchestrator/test/support/step-outputs.ts";
import {
  instance,
  observation,
  repository,
  reviewWalkthrough,
} from "../../../packages/orchestrator/test/support/task.ts";

// The fixture's review Run stored output `walkthrough`, written at commit aaa….
const path = "/api/runs/run-review/outputs/walkthrough/review";
const marks = (stamp: string, section: string) => ({
  version: 1,
  walkthrough: "walkthroughs/review.md",
  pr: 41,
  stamp,
  sections: { [section]: { hash: `hash-${section}`, at: "2026-12-06T10:00:00.000Z" } },
  files: { [`${section}//src/index.ts`]: { hash: "file", at: "2026-12-06T10:01:00.000Z" } },
});

/** Serves the operator API with `reads`, as the guard would for a request with `context`. */
const appFor = (reads: OperatorObservation["Service"], context: Layer.Layer<never>) =>
  HttpRouter.toWebHandler(
    apiRoutes.pipe(
      Layer.provide(catalogPools),
      HttpRouter.provideRequest(Layer.merge(Layer.mock(Operator)(reads), context)),
    ),
    { disableLogger: true },
  );

it.live("keeps each member's review marks to them, and refuses another commit's marks", () =>
  Effect.gen(function* () {
    const fixtureInstance = yield* instance;
    const requested = yield* Ref.make<ReadonlyArray<string>>([]);
    const outputs = yield* Layer.build(succeededStepOutputs);
    yield* Effect.flatMap(StepOutputStore, (store) =>
      store.write(
        StepOutputContext.make({
          attemptId: AttemptId.make("run-review/1"),
          runId: RunId.make("run-review"),
          stepName: StepName.make("run"),
          repository,
          itemNumber: Option.some(ItemNumber.make(41)),
        }),
        [reviewWalkthrough],
      ),
    ).pipe(Effect.provide(outputs));
    // One observation, and so one review store, serves every member's requests.
    const services = yield* Layer.build(
      observation(requested, [], undefined, Layer.succeedContext(outputs)).pipe(
        Layer.provide(fixedInstanceLayer(fixtureInstance)),
      ),
    );
    const reads = Context.get(services, OperatorObservation);
    const member = (login: string) =>
      Layer.succeed(ActingMember, Option.some(OperatorLogin.make(login)));
    const apps = {
      alice: appFor(reads, member("alice")),
      bob: appFor(reads, member("bob")),
      turn: appFor(
        reads,
        Layer.merge(
          member("alice"),
          Layer.succeed(RequestCredentialKind, Option.some("turn" as const)),
        ),
      ),
    };
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => Promise.all(Object.values(apps).map((app) => app.dispose()))),
    );
    const call = (as: keyof typeof apps, method: "GET" | "PUT", body?: Schema.Json) => {
      const init: RequestInit = { method, headers: { "content-type": "application/json" } };
      if (body !== undefined) init.body = jsonKey(body);
      return Effect.promise(() =>
        apps[as].handler(new Request(`http://localhost${path}`, init)),
      ).pipe(
        Effect.flatMap((response) =>
          Effect.promise(() => response.json()).pipe(
            Effect.map((json) => ({ status: response.status, body: json })),
          ),
        ),
      );
    };

    const empty = yield* call("alice", "GET");
    assert.deepStrictEqual(empty, { status: 200, body: null });

    const alices = marks("a".repeat(40), "intro");
    const saved = yield* call("alice", "PUT", alices);
    assert.deepStrictEqual(saved, { status: 200, body: { ok: true } });
    const reread = yield* call("alice", "GET");
    assert.deepStrictEqual(reread, { status: 200, body: alices });

    // Bob reads none of Alice's marks, and his save replaces only his own.
    const bobsFirst = yield* call("bob", "GET");
    assert.deepStrictEqual(bobsFirst, { status: 200, body: null });
    const bobs = marks("a".repeat(40), "design");
    const bobSaved = yield* call("bob", "PUT", bobs);
    assert.strictEqual(bobSaved.status, 200);
    const both = yield* Effect.all([call("alice", "GET"), call("bob", "GET")]);
    assert.deepStrictEqual(
      both.map(({ body }) => body),
      [alices, bobs],
    );

    const mismatched = yield* call("alice", "PUT", marks("b".repeat(40), "intro"));
    assert.strictEqual(mismatched.status, 409);
    assert.strictEqual(mismatched.body.error, "WalkthroughStampMismatchError");
    assert.include(mismatched.body.message, "a".repeat(40));
    const invalid = yield* call("alice", "PUT", { ...alices, version: 2 });
    assert.strictEqual(invalid.status, 400);
    // A supervisor turn can't change a member's marks.
    const turn = yield* call("turn", "PUT", alices);
    assert.strictEqual(turn.status, 403);
    const kept = yield* call("alice", "GET");
    assert.deepStrictEqual(kept.body, alices);
  }).pipe(Effect.scoped),
);
