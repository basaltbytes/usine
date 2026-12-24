import { assert, it } from "@effect/vitest";
import { ActivityPageView } from "@usine/api/activity";
import type { ActivityLogQuery } from "@usine/api/operator";
import { administratorPermissions, RequestPermissions } from "@usine/core/access";
import { ActivitySequence } from "@usine/core/activity";
import { Operator } from "@usine/orchestrator/operator";
import { Effect, Layer, Option } from "effect";
import { HttpRouter } from "effect/http";
import { apiRoutes } from "../src/http.ts";
import { apiCatalogs } from "./streams.ts";

it.live("reads one or more categories of the activity log, and refuses two cursors", () =>
  Effect.gen(function* () {
    const queries: Array<ActivityLogQuery> = [];
    const operator = Layer.mock(Operator)({
      activity: (query) => {
        queries.push(query);
        const page = ActivityPageView.make({ entries: [], next: null });
        return Effect.succeed(query.project === undefined ? Option.some(page) : Option.none());
      },
    });
    const app = HttpRouter.toWebHandler(
      apiRoutes.pipe(
        Layer.provide(apiCatalogs),
        HttpRouter.provideRequest(
          Layer.merge(operator, Layer.succeed(RequestPermissions, administratorPermissions)),
        ),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
    const read = Effect.fn(function* (search: string) {
      const response = yield* Effect.promise(() =>
        app.handler(new Request(`http://localhost/api/activity?${search}`)),
      );
      const body = yield* Effect.promise(() => response.json());
      return { status: response.status, body };
    });
    const one = yield* read("after=0&category=runs&failed=true");
    assert.deepStrictEqual(one, { status: 200, body: { entries: [], next: null } });
    yield* read("category=runs&category=checks&limit=100");
    assert.deepStrictEqual(queries, [
      { after: ActivitySequence.make(0), category: ["runs"], failed: true },
      { category: ["runs", "checks"], limit: 100 },
    ]);
    for (const search of ["before=9&after=3", "limit=101", "category=comments"]) {
      const refused = yield* read(search);
      assert.strictEqual(refused.status, 400, search);
      assert.strictEqual(refused.body.code, "request.invalid", search);
    }
    assert.lengthOf(queries, 2);
    const unknown = yield* read("project=removed");
    assert.strictEqual(unknown.status, 404);
    assert.strictEqual(unknown.body.code, "usine.project_not_found");
  }).pipe(Effect.scoped),
);
