import { catalog } from "@usine/agents/harness";
import { effortChoices, ModelCatalog, modelCatalog } from "@usine/core/agent/model-catalog";
import { Effect, Schema } from "effect";
import { expect, it } from "vitest";
import { harness } from "./support.ts";

it("serves at GET /models the catalog, with an effort for each harness that agents can use", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness();
      const response = yield* request("GET", "/models");
      expect(response.status).toBe(200);
      const models = yield* Schema.decodeUnknownEffect(ModelCatalog)(response.body);
      expect(models).toEqual(modelCatalog);
      for (const harness of catalog.ids)
        expect(effortChoices(models, { harness, model: "unlisted" }), harness).not.toEqual([]);
    }).pipe(Effect.scoped),
  ));
