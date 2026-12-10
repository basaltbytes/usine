import { canonicalLabelName, type DeclaredLabel, RepositoryLabel } from "@usine/core/label";
import type { RepositoryName } from "@usine/core/repository";
import { failureStatus } from "@usine/github/failure";
import { NewRepositoryLabel } from "@usine/github/label-writer";
import type { PluginGitHub } from "@usine/github/plugin";
import { RepositoryLabelColor, RepositoryLabelName } from "@usine/github/polling";
import { DateTime, Effect, Option, Result } from "effect";
import { LabelFinding } from "./cycle.ts";

/**
 * The repository label catalog after creation attempts, with failures and any requested polling
 * backoff.
 */
export interface LabelReconciliation {
  /** The existing catalog plus successfully created labels, sorted by name. */
  readonly labels: ReadonlyArray<RepositoryLabel>;
  /** Label creation failures; a rate limit defers the remaining declarations. */
  readonly findings: ReadonlyArray<LabelFinding>;
  /** Whether a label was created, so the poll cursor must drop its catalog ETag. */
  readonly catalogChanged: boolean;
  /**
   * The time a creation rate limit asks the next cycle to wait until. This cycle's triggers still
   * run.
   */
  readonly nextPollAt: Option.Option<DateTime.Utc>;
}

const driftFields = (
  declared: DeclaredLabel,
  existing: RepositoryLabel,
): ReadonlyArray<"color" | "description"> => {
  const drift: Array<"color" | "description"> = [];
  if (
    Option.isSome(declared.color) &&
    existing.color.toLowerCase() !== declared.color.value.toLowerCase()
  ) {
    drift.push("color");
  }
  if (
    Option.isSome(declared.description) &&
    !Option.contains(existing.description, declared.description.value)
  ) {
    drift.push("description");
  }
  return drift;
};

const createInput = (label: DeclaredLabel): NewRepositoryLabel =>
  NewRepositoryLabel.make({
    name: RepositoryLabelName.make(label.name),
    color: Option.map(label.color, RepositoryLabelColor.make),
    description: label.description,
  });

/**
 * Creates the labels in `declared` that `existing` lacks, comparing names without case, through
 * `labels`. Existing labels remain unchanged; failures become findings, and a rate limit stops
 * further creation attempts.
 */
export const reconcileLabels = Effect.fn("GitHubSource.reconcileLabels")(function* (
  labels: PluginGitHub["Service"]["labels"],
  repository: RepositoryName,
  declared: ReadonlyArray<DeclaredLabel>,
  existing: ReadonlyArray<RepositoryLabel>,
) {
  yield* Effect.annotateCurrentSpan({ repository });
  const catalog = [...existing];
  const byName = new Map(existing.map((label) => [canonicalLabelName(label.name), label]));
  const findings: Array<LabelFinding> = [];
  let catalogChanged = false;
  let nextPollAt = Option.none<DateTime.Utc>();

  for (const declaration of declared) {
    const current = byName.get(canonicalLabelName(declaration.name));
    if (current !== undefined) {
      const drift = driftFields(declaration, current);
      if (drift.length > 0) {
        yield* Effect.logWarning(
          "Declared GitHub label differs from the existing repository label; left unchanged",
          { repository, label: declaration.name, drift: drift.join(", ") },
        );
      } else {
        yield* Effect.logDebug("Declared GitHub label already exists", {
          repository,
          label: declaration.name,
        });
      }
      continue;
    }

    const created = yield* Effect.result(labels.create(repository, createInput(declaration)));
    if (Result.isFailure(created)) {
      const error = created.failure;
      findings.push(
        LabelFinding.make({
          repository,
          label: declaration.name,
          errorTag: error._tag,
          message: error.message,
          ...failureStatus(error),
        }),
      );
      if (error._tag === "GitHubRateLimitError") {
        nextPollAt = Option.some(error.retryAt);
        yield* Effect.logWarning(
          "Label creation rate-limited; remaining declarations deferred and trigger evaluation continues",
          {
            repository,
            label: declaration.name,
            errorTag: error._tag,
            message: error.message,
            retryAt: DateTime.formatIso(error.retryAt),
          },
        );
        break;
      }
      yield* Effect.logError(
        "Declared GitHub label could not be created; trigger evaluation continues",
        { repository, label: declaration.name, errorTag: error._tag, message: error.message },
      );
      continue;
    }

    const label = RepositoryLabel.make({
      name: created.success.name,
      color: created.success.color,
      description: created.success.description,
    });
    catalog.push(label);
    byName.set(canonicalLabelName(label.name), label);
    catalogChanged = true;
    yield* Effect.logInfo("Created declared GitHub label", { repository, label: label.name });
  }

  catalog.sort((left, right) => left.name.localeCompare(right.name));
  return { labels: catalog, findings, catalogChanged, nextPollAt } satisfies LabelReconciliation;
});
