import { type DeclaredLabel, RepositoryLabel } from "@usine/core/label";
import type { StreamName } from "@usine/core/plugin";
import type { RepositoryName } from "@usine/core/repository";
import type { GitHubError } from "@usine/github/identity";
import { issueStreamName, pullRequestStreamName } from "@usine/github/items";
import { gitHubItemKey } from "@usine/github/item";
import { PluginGitHub, type RepositoryNotRegisteredError } from "@usine/github/plugin";
import {
  type ChangedItem,
  EntityTag,
  RepositoryLabelCatalog,
  type RepositoryLabelDetection,
} from "@usine/github/polling";
import type { TriggerIntake } from "@usine/plugin/source";
import { DateTime, Effect, Option, Result, Schema } from "effect";
import { latestPollAt } from "@usine/github/failure";
import { gitHubObservation } from "../observation.ts";
import {
  type InterruptedRepositoryCycle,
  type PollFailure,
  pollFailure,
  repositoryFailureLogFields,
} from "./cycle.ts";
import { type LabelReconciliation, reconcileLabels } from "./label-reconciliation.ts";

/** The label catalog that a cycle starts from: its ETag and the labels it stands for. */
export interface StoredLabelCatalog {
  readonly entityTag: Option.Option<EntityTag>;
  /** The labels of the catalog that `entityTag` stands for, or `None` before the first read. */
  readonly labels: Option.Option<ReadonlyArray<RepositoryLabel>>;
}

/** The result of one repository's label catalog request in a cycle. */
interface LabelCatalogCycle extends StoredLabelCatalog {
  /** Whether the ETag changed; the cursor persists it even if no Item changed. */
  readonly entityTagChanged: boolean;
  /**
   * The catalog confirmed this cycle: a fresh body, or the stored catalog on a 304. `None` if
   * the request failed, so provisioning waits instead of re-creating existing labels.
   */
  readonly confirmedLabels: Option.Option<ReadonlyArray<RepositoryLabel>>;
  readonly failures: ReadonlyArray<PollFailure>;
  readonly nextPollAt: Option.Option<DateTime.Utc>;
}

/** The reconciliation result when the cycle has no confirmed catalog. */
const DEFERRED_RECONCILIATION: LabelReconciliation = {
  labels: [],
  findings: [],
  catalogChanged: false,
  nextPollAt: Option.none(),
};

/**
 * Refreshes the label catalog that the intake stores for the Board and label preflight. On a
 * failed request, keeps the stored catalog and ETag and defers provisioning.
 */
const applyLabelCatalog = Effect.fn("PollingTriggers.applyLabelCatalog")(function* (
  intake: TriggerIntake,
  repository: RepositoryName,
  stored: StoredLabelCatalog,
  result: Result.Result<RepositoryLabelDetection, GitHubError | RepositoryNotRegisteredError>,
) {
  yield* Effect.annotateCurrentSpan({ repository });
  const unchanged = {
    ...stored,
    entityTagChanged: false,
    confirmedLabels: Option.none(),
    failures: [],
    nextPollAt: Option.none(),
  } satisfies LabelCatalogCycle;
  if (Result.isFailure(result)) {
    const error = result.failure;
    if (error._tag === "GitHubRateLimitError") {
      yield* Effect.logWarning(
        "Label catalog rate-limited; kept the stored catalog and deferred label provisioning",
        {
          repository,
          operation: error.operation,
          retryAt: DateTime.formatIso(error.retryAt),
        },
      );
      return { ...unchanged, nextPollAt: Option.some(error.retryAt) };
    }
    yield* Effect.logError(
      "Label catalog request failed; kept the stored catalog, deferred label provisioning, and evaluated items anyway",
      { repository, ...repositoryFailureLogFields(error) },
    );
    return { ...unchanged, failures: [pollFailure(repository, error)] };
  }
  const detection = result.success;
  if (!Schema.is(RepositoryLabelCatalog)(detection)) {
    if (Option.isNone(stored.labels)) {
      // The ETag stands for a catalog that the cursor doesn't hold, such as one that an earlier
      // version stored elsewhere, so drop it and fetch the full catalog next cycle.
      yield* Effect.logWarning(
        "Repository label catalog unchanged (304) but the cursor holds no catalog; refetching next cycle and deferring label provisioning",
        { repository },
      );
      return { ...unchanged, entityTag: Option.none(), entityTagChanged: true };
    }
    yield* Effect.logDebug("Repository label catalog unchanged (304)", { repository });
    return { ...unchanged, confirmedLabels: stored.labels };
  }
  yield* intake.labelCatalog(repository, detection.labels);
  return {
    ...unchanged,
    entityTag: detection.entityTag,
    labels: Option.some(detection.labels),
    entityTagChanged: true,
    confirmedLabels: Option.some(detection.labels),
  };
});

/**
 * Refreshes and reconciles one repository's label catalog before change detection, and returns
 * the catalog to persist after Item processing. Fails when the intake can't store the catalog.
 */
export const synchronizeLabels = Effect.fn("PollingTriggers.synchronizeLabels")(function* (
  intake: TriggerIntake,
  repository: RepositoryName,
  declared: ReadonlyArray<DeclaredLabel>,
  stored: StoredLabelCatalog,
) {
  yield* Effect.annotateCurrentSpan({ repository });
  const github = yield* PluginGitHub;
  const result = yield* Effect.result(github.polling.labels(repository, stored.entityTag));
  const catalog = yield* applyLabelCatalog(intake, repository, stored, result);
  const reconciliation = yield* Option.match(catalog.confirmedLabels, {
    onNone: () => Effect.succeed(DEFERRED_RECONCILIATION),
    onSome: (confirmed) => reconcileLabels(github.labels, repository, declared, confirmed),
  });
  const preflight = {
    catalog: reconciliation.catalogChanged
      ? { entityTag: Option.none<EntityTag>(), labels: Option.some(reconciliation.labels) }
      : { entityTag: catalog.entityTag, labels: catalog.labels },
    entityTagChanged: catalog.entityTagChanged || reconciliation.catalogChanged,
    failures: catalog.failures,
    preflightFindings: reconciliation.findings,
    nextPollAt: latestPollAt([catalog.nextPollAt, reconciliation.nextPollAt]),
  };
  if (reconciliation.catalogChanged) {
    yield* intake.labelCatalog(repository, reconciliation.labels).pipe(
      // Provisioning may have reported failures before the catalog's storage fails. Keep those
      // findings, as for a later Item failure.
      Effect.mapError((error): InterruptedRepositoryCycle => ({
        _tag: "InterruptedRepositoryCycle",
        error,
        failures: preflight.failures,
        preflightFindings: preflight.preflightFindings,
        nextPollAt: preflight.nextPollAt,
      })),
    );
  }
  return preflight;
});

/** Returns the stream of a changed issue or pull request. */
export const changedItemStream = (changed: ChangedItem): StreamName =>
  changed._tag === "ChangedIssue" ? issueStreamName : pullRequestStreamName;

/**
 * Fetches a detected Item and hands it to `intake`, which stores its Board projection whether or
 * not any Loop applies, and evaluates its Loops. Reads the Item's cycle generation before the
 * fetch.
 */
export const observeChangedItem = Effect.fn("PollingTriggers.observeChangedItem")(function* (
  intake: TriggerIntake,
  repository: RepositoryName,
  changed: ChangedItem,
) {
  yield* Effect.annotateCurrentSpan({ repository, item: changed.number });
  const github = yield* PluginGitHub;
  const itemKey = gitHubItemKey(repository, changed.number);
  const cycleGeneration = yield* intake.generation(itemKey);
  const snapshot = yield* github.polling.snapshot(repository, changed);
  const observation = yield* gitHubObservation(
    repository,
    {
      stream: changedItemStream(changed),
      item: itemKey,
      number: changed.number,
      contentHash: snapshot.contentHash,
      payload: snapshot.payload,
    },
    cycleGeneration,
  );
  yield* Effect.logDebug("Fetched changed-item snapshot", {
    repository,
    item: changed.number,
    stream: observation.stream,
    contentHash: snapshot.contentHash,
  });
  const cycle = yield* intake.observe(observation);
  return { snapshot, observation, cycle };
});
