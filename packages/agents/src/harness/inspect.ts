import { ModelId } from "@usine/core/agent/brain";
import {
  HarnessReport,
  MAX_MODEL_NAME,
  MAX_REPORTED_MODELS,
  OfferedModel,
  SignInLabel,
} from "@usine/core/computer";
import { Effect, Option, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { probeOutput } from "../preflight/command.ts";
import type { HarnessDescriptor } from "./harness.ts";
import type { ProbeTarget } from "./runtime.ts";
import { meetsMinimum, releaseOf } from "./version.ts";

/** A model as a harness lists it. */
interface ListedModel {
  readonly id: string;
  /** The model's name for members, if the harness has one. */
  readonly label?: string | undefined;
}

/** What a harness's own checks found about its sign-in and its models. */
export interface SignInCheck {
  /** `None` when the harness is signed out. */
  readonly signIn: Option.Option<SignInLabel>;
  /** What the member does so that usine can use the harness, when signing in isn't enough. */
  readonly problem: Option.Option<string>;
  readonly models: ReadonlyArray<ListedModel>;
}

export const signedOut: SignInCheck = {
  signIn: Option.none(),
  problem: Option.none(),
  models: [],
};

/** Returns the label of a subscription, such as `Claude Max` for the plan `max` of `Claude`. */
export const planLabel = (product: string, plan: string): SignInLabel => {
  const words = plan.split(/[_\s-]+/u).filter((word) => word !== "");
  const named = words.map((word) => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`);
  return SignInLabel.make([product, ...named].join(" ").slice(0, 100));
};

const decodeModelId = Schema.decodeOption(ModelId);

/** Returns the models that a report has room for, each with a name that fits. */
const offered = (models: ReadonlyArray<ListedModel>): ReadonlyArray<OfferedModel> =>
  models
    .flatMap(({ id, label }) =>
      id.length > MAX_MODEL_NAME
        ? []
        : Option.toArray(decodeModelId(id)).map((model) =>
            OfferedModel.make({ id: model, label: (label || id).slice(0, MAX_MODEL_NAME) }),
          ),
    )
    .slice(0, MAX_REPORTED_MODELS);

/** How long one harness's checks can take in all. */
const INSPECTION_TIMEOUT = "45 seconds";

/**
 * Reports the harness of `descriptor` where `target` runs: whether its binary runs and is new
 * enough, and what `check` finds about its sign-in and models. A check that fails or takes too
 * long is logged, and reports the harness as signed out.
 */
export const inspectHarness = Effect.fn("HarnessInspection.inspect")(function* (
  { id, label, worker }: HarnessDescriptor,
  target: ProbeTarget,
  check: Effect.Effect<
    SignInCheck,
    { readonly message: string },
    ChildProcessSpawner.ChildProcessSpawner
  >,
) {
  yield* Effect.annotateCurrentSpan({ harness: id });
  const minimumVersion = Option.getOrElse(worker.minimumVersion, () => "0.0.0");
  const report = (found: Partial<Parameters<typeof HarnessReport.make>[0]>) =>
    HarnessReport.make({
      harness: id,
      found: false,
      version: Option.none(),
      minimumVersion,
      meetsMinimum: false,
      signedIn: false,
      signIn: Option.none(),
      problem: Option.none(),
      models: [],
      ...found,
    });
  const version = yield* probeOutput(target.host, target.environment, id, "binary", id, [
    "--version",
  ]).pipe(
    Effect.map(({ exitCode, stdout }) => (exitCode === 0 ? Option.some(stdout) : Option.none())),
    Effect.catch(({ message }) =>
      Effect.logInfo("Harness not found on this computer", { harness: id, reason: message }).pipe(
        Effect.as(Option.none<string>()),
      ),
    ),
  );
  if (Option.isNone(version)) return report({});
  const release = releaseOf(version.value);
  const installed = {
    found: true,
    version: Option.map(release, ({ text }) => text.slice(0, 100)),
    meetsMinimum: meetsMinimum(release, releaseOf(minimumVersion)),
  };
  if (!installed.meetsMinimum) {
    yield* Effect.logInfo("Harness on this computer is older than usine needs", {
      harness: id,
      version: Option.getOrNull(installed.version),
      minimum: minimumVersion,
    });
    return report(installed);
  }
  const {
    signIn,
    problem,
    models: listed,
  } = yield* check.pipe(
    Effect.timeout(INSPECTION_TIMEOUT),
    Effect.catch((error) =>
      Effect.logWarning(`Could not read the sign-in of ${label} on this computer`, {
        harness: id,
        reason: error.message,
      }).pipe(Effect.as(signedOut)),
    ),
  );
  const models = offered(listed);
  if (models.length < listed.length)
    yield* Effect.logWarning("Left models out of a harness's report", {
      harness: id,
      listed: listed.length,
      reported: models.length,
    });
  yield* Effect.logInfo("Checked a harness on this computer", {
    harness: id,
    version: Option.getOrNull(installed.version),
    signIn: Option.getOrNull(signIn),
    problem: Option.getOrNull(problem),
    models: models.length,
  });
  return report({ ...installed, signedIn: Option.isSome(signIn), signIn, problem, models });
});
