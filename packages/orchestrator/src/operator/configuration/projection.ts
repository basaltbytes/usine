import { DateTime, Match, Option } from "effect";
import type { PreflightCheck } from "../../worker-status.ts";
import {
  PassedCheckView,
  DegradedCheckView,
  DeferredCheckView,
  FailedCheckView,
  PreflightCheckView,
} from "./view.ts";
import type { WorkerPreflight } from "../../worker-status.ts";
import { HarnessPreflightView } from "./view.ts";
import { WorkerPreflightView } from "./view.ts";
import { labelIdentifier } from "@usine/config/configuration";
import type { ConfigurationView } from "./view.ts";
import {
  LoopSummaryView,
  AgentSummaryView,
  WorkerSummaryView,
  FileFailureView,
  ConfigurationSummaryView,
} from "./summary.ts";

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
    loops: view.loops.map(({ name, stream, cron, agent, approval, paused }) =>
      LoopSummaryView.make({ name, stream, cron, agent, approval, paused }),
    ),
    quarantinedLoops: view.quarantinedLoops.map(({ name, file, error }) =>
      FileFailureView.make({ name, file, message: error.message }),
    ),
    agents: view.agents.map(({ name, harness, model, effort }) =>
      AgentSummaryView.make({ name, harness, model, effort }),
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
