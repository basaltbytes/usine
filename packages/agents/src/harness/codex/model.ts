import { Harness } from "@usine/core/agent/brain";
import { Effect, Option, Schema } from "effect";
import { ModelListParams, ModelListResponse } from "../../protocol/codex/codex.ts";
import { UnknownModelError, UnsupportedEffortError } from "../../runtime.ts";
import type { SessionSpec } from "../contract.ts";
import type { CodexClient, CodexConnection } from "./app-server.ts";
import { decodeResponse } from "./codec.ts";

/** A model of the app server's catalog. */
type CodexModel = (typeof ModelListResponse.Type.data)[number];

/** Reads every page of the app server's model catalog, with the models that Codex hides. */
export const listCodexModels = Effect.fn("Codex.listModels")(function* (
  connection: CodexConnection,
  client: CodexClient,
) {
  const models: Array<CodexModel> = [];
  let cursor: string | null = null;
  do {
    const params: ModelListParams = { cursor, includeHidden: true, limit: 100 };
    const encodedModelListParams = yield* Schema.encodeEffect(Schema.toCodecJson(ModelListParams))(
      params,
    ).pipe(Effect.orDie);
    const response = yield* connection.request("launch", "model/list", encodedModelListParams);
    const page = yield* decodeResponse(ModelListResponse, "launch", client, "model list", response);
    models.push(...page.data);
    cursor = page.nextCursor ?? null;
  } while (cursor !== null);
  return models;
});

/** Returns every model name that `checkCodexModel` accepts from `models`. */
export const codexModelNames = (models: ReadonlyArray<CodexModel>): ReadonlyArray<string> =>
  models.flatMap(({ id, model }) => [id, model]);

/**
 * Checks the brain of `spec` against the app server's model catalog. Returns the reasoning effort
 * to send for the model, and fails for a model or effort that Codex doesn't offer. An empty catalog,
 * such as after a failed catalog request, skips both checks with a warning. `cliVersion` is
 * the version that `initializeCodex` returned; the unknown-model error names it. That error lists the
 * models that Codex shows, and its log entry also lists the hidden ones.
 */
export const checkCodexModel = Effect.fn("Codex.checkModel")(function* (
  connection: CodexConnection,
  client: CodexClient,
  spec: SessionSpec,
  cliVersion: Option.Option<string>,
) {
  const models = yield* listCodexModels(connection, client);
  const requestedModel = spec.session.brain.model;
  const effort = spec.session.brain.effort === "off" ? "none" : spec.session.brain.effort;
  if (models.length === 0) {
    yield* Effect.logWarning(
      "Codex listed no models; launching without the model and effort checks",
      { model: requestedModel, effort, cliVersion: Option.getOrNull(cliVersion) },
    );
    return effort;
  }
  const catalogModel = models.find(
    (model) => model.id === requestedModel || model.model === requestedModel,
  );
  if (catalogModel === undefined) {
    const offered = models.filter(({ hidden }) => hidden !== true).map(({ id }) => id);
    yield* Effect.logError("Codex rejected an unknown model", {
      model: requestedModel,
      offered,
      hidden: models.filter(({ hidden }) => hidden === true).map(({ id }) => id),
      cliVersion: Option.getOrNull(cliVersion),
    });
    const release = Option.match(cliVersion, {
      onNone: () => "Codex CLI (version unreported)",
      onSome: (version) => `Codex CLI ${version}`,
    });
    return yield* UnknownModelError.make({
      harness: Harness.make("codex"),
      model: requestedModel,
      message: `${release} has no model "${requestedModel}". Offered models: ${offered.length > 0 ? offered.join(", ") : "none"}.`,
    });
  }
  const supportedEfforts = catalogModel.supportedReasoningEfforts;
  if (
    supportedEfforts !== undefined &&
    supportedEfforts.length > 0 &&
    !supportedEfforts.some((option) => option.reasoningEffort === effort)
  ) {
    yield* Effect.logError("Codex rejected an unsupported effort", {
      effort: spec.session.brain.effort,
      model: requestedModel,
      supported: supportedEfforts.map((option) => option.reasoningEffort),
    });
    return yield* UnsupportedEffortError.make({
      harness: Harness.make("codex"),
      model: requestedModel,
      effort: spec.session.brain.effort,
      message: `Codex model "${requestedModel}" doesn't support effort ${effort}`,
    });
  }
  return effort;
});
