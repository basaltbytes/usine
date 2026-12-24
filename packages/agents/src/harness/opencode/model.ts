import { type BrainSpec, Harness } from "@usine/core/agent/brain";
import type { ModelProvider } from "@usine/core/agent/provider";
import { Effect, Option } from "effect";
import { PoolUnavailableError, UnknownModelError, UnsupportedEffortError } from "../../runtime.ts";
import type { ModelChoice } from "../harness.ts";
import { apiKeys } from "../pool.ts";
import { type OpenCodeApi, query } from "./api.ts";
import { Models } from "./codec.ts";
import { effortVariant } from "./config.ts";
import { opencode } from "./descriptor.ts";

/**
 * Returns the provider and model that `brain` selects in OpenCode's `provider/model` notation, such
 * as `opencode-go/glm-5.3`, from the descriptor. Fails for a provider that the descriptor doesn't
 * list, and for an empty model ID after the provider.
 */
export const modelChoice = Effect.fn("OpenCode.modelChoice")(function* (brain: BrainSpec) {
  yield* Effect.annotateCurrentSpan({ model: brain.model });
  return yield* Effect.fromResult(opencode.providerOf(brain.model)).pipe(
    Effect.tapError(() =>
      Effect.logError("OpenCode can't select a provider for the model", {
        model: brain.model,
        providers: opencode.providers.map(({ id }) => id).join(","),
      }),
    ),
  );
});

/**
 * Reads the models that OpenCode lists in directory `cwd`, or in its own directory without one,
 * which needs no provider request.
 */
export const listModels = Effect.fn("OpenCode.listModels")(function* (
  api: OpenCodeApi,
  cwd: Option.Option<string>,
) {
  const { data } = yield* api.read(
    Models,
    "launch",
    "GET",
    Option.match(cwd, {
      onNone: () => "/api/model",
      onSome: (directory) => `/api/model?${query("location[directory]", directory)}`,
    }),
  );
  return data;
});

/** The models that OpenCode lists. */
type ListedModels = (typeof Models.Type)["data"];

/**
 * Returns every model name that selects one of the models of `provider` that `listed` has turned on:
 * its ID after the provider, and the ID alone for the provider that OpenCode uses without a prefix.
 */
export const openCodeModelNames = (
  listed: ListedModels,
  provider: ModelProvider,
): ReadonlyArray<string> =>
  listed
    .filter(({ providerID, enabled }) => enabled && providerID === provider.id)
    .flatMap(({ id }) =>
      provider.id === opencode.providers[0]?.id && !id.includes("/")
        ? [`${provider.id}/${id}`, id]
        : [`${provider.id}/${id}`],
    );

/** Returns the entry of `choice` in `listed`, which OpenCode may have turned off. */
export const listedModel = (listed: ListedModels, choice: ModelChoice) =>
  listed.find(({ providerID, id }) => providerID === choice.provider.id && id === choice.model);

/**
 * Checks `brain` against `listed`, the models that OpenCode lists for `choice`'s provider. Returns
 * the session's model with the reasoning variant for its effort. Fails with `UnknownModelError` for
 * a model that OpenCode doesn't list, `PoolUnavailableError` for one that it turned off, and
 * `UnsupportedEffortError` for an effort that it has no variant for.
 */
export const checkListedModel = Effect.fn("OpenCode.checkListedModel")(function* (
  listed: ListedModels,
  brain: BrainSpec,
  choice: ModelChoice,
) {
  const provider = choice.provider.id;
  yield* Effect.annotateCurrentSpan({ model: brain.model, effort: brain.effort, provider });
  const model = listedModel(listed, choice);
  if (model === undefined) {
    yield* Effect.logError("OpenCode has no model for the brain", {
      model: brain.model,
      provider,
    });
    return yield* UnknownModelError.make({
      harness: Harness.make("opencode"),
      model: brain.model,
      message: `OpenCode has no model "${choice.model}" for the ${provider} provider`,
    });
  }
  if (!model.enabled) {
    // OpenCode lists the model but turned it off on this worker, which no Agent edit changes.
    yield* Effect.logError("OpenCode lists the brain's model but turned it off", {
      model: brain.model,
      provider,
    });
    return yield* PoolUnavailableError.make({
      harness: Harness.make("opencode"),
      model: brain.model,
      pool: apiKeys.id,
      message: `OpenCode on the worker lists the model "${choice.model}" for the ${provider} provider but turned it off. Check the worker's OpenCode configuration and the provider's credential.`,
    });
  }
  const variant = effortVariant(brain.effort);
  if (!model.variants.some(({ id }) => id === variant)) {
    yield* Effect.logError("OpenCode has no variant for the brain's effort", {
      model: brain.model,
      effort: brain.effort,
      variants: model.variants.map(({ id }) => id).join(","),
    });
    return yield* UnsupportedEffortError.make({
      harness: Harness.make("opencode"),
      model: brain.model,
      effort: brain.effort,
      message: `OpenCode model "${brain.model}" has no variant for effort ${brain.effort}; it offers ${model.variants.map(({ id }) => id).join(", ") || "none"}`,
    });
  }
  return { providerID: provider, id: choice.model, variant };
});

/** Checks `brain` as `checkListedModel` does, against the models that OpenCode lists in `cwd`. */
export const checkModel = Effect.fn("OpenCode.checkModel")(function* (
  api: OpenCodeApi,
  brain: BrainSpec,
  choice: ModelChoice,
  cwd: Option.Option<string>,
) {
  const listed = yield* listModels(api, cwd);
  return yield* checkListedModel(listed, brain, choice);
});
