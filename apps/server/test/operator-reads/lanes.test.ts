import { assert, it } from "@effect/vitest";
import type { ProjectionRevision } from "@usine/engine/run-reader";
import type { ItemLabelMutation } from "@usine/github/item-writer";
import { Effect, Layer, Option, Ref } from "effect";
import { HttpRouter } from "effect/http";
import { fixedInstanceLayer } from "../../../../packages/orchestrator/test/support/current-instance.ts";
import {
  type RecordedApproval,
  projectLoopsInstance,
  testLayer,
} from "../../../../packages/orchestrator/test/support/operator.ts";
import { apiRoutes } from "../../src/http.ts";
import { apiCatalogs } from "../streams.ts";

it.live(
  "lists the project's writable lanes only when the project exists and the lane is missing",
  () =>
    Effect.gen(function* () {
      const approvals = yield* Ref.make<ReadonlyArray<RecordedApproval>>([]);
      const writes = yield* Ref.make<ItemLabelMutation | null>(null);
      const reads = yield* Ref.make(0);
      const revision = yield* Ref.make(Option.none<ProjectionRevision>());
      const instance = yield* projectLoopsInstance;
      const operator = testLayer(approvals, writes, reads, revision).pipe(
        Layer.provide(fixedInstanceLayer(instance)),
      );
      const app = HttpRouter.toWebHandler(
        apiRoutes.pipe(Layer.provide(apiCatalogs), HttpRouter.provideRequest(operator)),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
      const missing = (project: string) =>
        Effect.promise(() =>
          app.handler(new Request(`http://localhost/api/projects/${project}/lanes/Typo/items`)),
        );
      const lane = yield* missing("alpha");
      assert.strictEqual(lane.status, 404);
      const laneError: unknown = yield* Effect.promise(() => lane.json());
      assert.deepStrictEqual(laneError, {
        code: "usine.lane_not_found",
        data: {
          lane: "Typo",
          reason: "missing",
          writableLanes: "authored:In review",
          writableCount: 1,
        },
        message:
          "Lane Typo was not found on the board. Use the writable lane ID authored:In review.",
      });
      const project = yield* missing("absent");
      assert.strictEqual(project.status, 404);
      const projectError: unknown = yield* Effect.promise(() => project.json());
      assert.deepStrictEqual(projectError, {
        code: "usine.project_not_found",
        data: { project: "absent" },
        message: "Project absent was not found.",
      });
    }),
);
