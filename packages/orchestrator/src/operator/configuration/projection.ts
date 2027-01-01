import { loopEnvironment } from "@usine/config/payload-slices";
import type { StreamDescriptor } from "@usine/plugin/stream";
import { StreamView } from "@usine/api/configuration";
import { Struct } from "effect";
import { DateTime, Match, Option } from "effect";
import type { PreflightCheck } from "../../worker-status.ts";
import {
  PassedCheckView,
  DegradedCheckView,
  DeferredCheckView,
  FailedCheckView,
  PreflightCheckView,
} from "@usine/api/configuration";
import type { WorkerPreflight } from "../../worker-status.ts";
import { HarnessPreflightView } from "@usine/api/configuration";
import { WorkerPreflightView } from "@usine/api/configuration";
import { type ConfigurationRevision, labelIdentifier } from "@usine/config/configuration";
import { ConfigurationRevisionView } from "@usine/api/configuration";
import type { ConfigurationView } from "@usine/api/configuration";
import {
  LoopSummaryView,
  AgentSummaryView,
  WorkerSummaryView,
  FileFailureView,
  ConfigurationSummaryView,
} from "@usine/api/configuration";

/** Returns the operator API view of a preflight check. */
export const checkView = (check: PreflightCheck): PreflightCheckView =>
  Match.valueTags(check, {
    Passed: ({ checkedAt }) => PassedCheckView.make({ checkedAt: DateTime.formatIso(checkedAt) }),
    Degraded: ({ checkedAt, message }) =>
      DegradedCheckView.make({ checkedAt: DateTime.formatIso(checkedAt), message }),
    Deferred: ({ checkedAt, message }) =>
      DeferredCheckView.make({ checkedAt: DateTime.formatIso(checkedAt), message }),
    Failed: ({ checkedAt, capability, message }) =>
      FailedCheckView.make({
        checkedAt: DateTime.formatIso(checkedAt),
        capability: Option.getOrNull(capability),
        message,
      }),
  });

export const workerPreflightView = (preflight: WorkerPreflight): WorkerPreflightView =>
  WorkerPreflightView.make({
    worker: preflight.worker,
    prerequisites: Option.getOrNull(Option.map(preflight.prerequisites, checkView)),
    harnesses: preflight.harnesses.map(({ harness, check }) =>
      HarnessPreflightView.make({ harness, check: checkView(check) }),
    ),
    containerLimits: Option.getOrNull(preflight.containerLimits),
    findings: preflight.findings,
  });

/** Returns the summary of `view`. */
export const configurationSummary = (view: ConfigurationView): ConfigurationSummaryView =>
  ConfigurationSummaryView.make({
    projects: view.projects.map(({ id, name, repositories }) => ({ id, name, repositories })),
    repositories: view.repositories.map(({ name, tags }) => ({ name, tags })),
    loops: view.loops.map(({ name, stream, settings, backfill, agent, approval, paused }) =>
      LoopSummaryView.make({ name, stream, settings, backfill, agent, approval, paused }),
    ),
    quarantinedLoops: view.quarantinedLoops.map(({ name, file, error }) =>
      FileFailureView.make({ name, file, message: error.message }),
    ),
    agents: view.agents.map(({ name, harness, model, options, modelWarnings }) =>
      AgentSummaryView.make({ name, harness, model, options, modelWarnings }),
    ),
    invalidAgents: view.invalidAgents.map(({ name, file, error }) =>
      FileFailureView.make({ name, file, message: error.message }),
    ),
    workers: view.workers.map(({ name, kind, maxConcurrentAttempts, paused, slots }) =>
      WorkerSummaryView.make({ name, kind, maxConcurrentAttempts, paused, slots }),
    ),
    removedWorkers: view.removedWorkers,
    labels: view.projects.flatMap(({ id, labels }) =>
      labels.map(({ name }) => labelIdentifier(id, name)),
    ),
    bindings: view.bindings.length,
    settings: view.settings,
  });

/**
 * Converts `revision` to an operator response, replacing absent optional values with null and
 * listing affected entities.
 */
export const configurationRevisionView = (
  revision: ConfigurationRevision,
): ConfigurationRevisionView =>
  ConfigurationRevisionView.make({
    ...revision,
    actor: Option.getOrNull(revision.actor),
    message: Option.getOrNull(revision.message),
    entities: revision.changes.map(({ key }) => key),
    changes: revision.changes.map((change) => ({
      ...change,
      before: Option.getOrNull(change.before),
      after: Option.getOrNull(change.after),
    })),
  });

/** Returns the view of `descriptor`. */
export const streamView = (descriptor: StreamDescriptor): StreamView =>
  StreamView.make({
    ...Struct.omit(descriptor, ["settings"]),
    environment: loopEnvironment(descriptor.environment),
  });
