import type { SshWorker } from "@usine/config/factory";
import { RunId } from "@usine/core/run";
import type { MachineStatus } from "@usine/executor";
import { DateTime, Option } from "effect";
import type { ProvisioningPause } from "../../worker-status.ts";
import {
  MachineQuotaWait,
  MachineView,
  ProvisioningPauseView,
  HetznerProvisionerView,
  BoatProvisionerView,
  BoxdProvisionerView,
  ProvisionerView,
} from "@usine/api/workers";

export const quotaWaits = (
  pauses: ReadonlyArray<ProvisioningPause>,
): ReadonlyMap<RunId, MachineQuotaWait> =>
  new Map(
    pauses.flatMap((pause) =>
      Option.match(pause.quota, {
        onNone: () => [],
        onSome: (message) =>
          pause.waitingRuns.map(
            (runId) => [runId, MachineQuotaWait.make({ worker: pause.worker, message })] as const,
          ),
      }),
    ),
  );

export const machineView = (machine: MachineStatus): MachineView =>
  MachineView.make({
    worker: machine.worker,
    provider: machine.provider,
    state: machine.state,
    id: Option.getOrNull(machine.id),
    runId: Option.getOrNull(machine.runId),
    attemptId: Option.getOrNull(machine.attemptId),
    since: DateTime.formatIso(machine.since),
    attempts: machine.attempts,
  });

export const provisioningPauseView = (pause: ProvisioningPause): ProvisioningPauseView =>
  ProvisioningPauseView.make({
    reason: pause.reason,
    message: pause.message,
    failures: pause.failures,
    failedAt: DateTime.formatIso(pause.failedAt),
    retryAt: DateTime.formatIso(pause.retryAt),
    blocked: pause.blocked,
  });

/** Returns the operator view of an SSH Worker's provisioner, or null for a long-lived machine. */
export const provisionerView = (worker: SshWorker): ProvisionerView | null =>
  Option.match(worker.provisioner, {
    onNone: () => null,
    onSome: (settings): ProvisionerView =>
      settings.provider === "hetzner"
        ? HetznerProvisionerView.make({
            tokenEnv: settings.tokenEnv,
            serverType: settings.serverType,
            location: settings.location,
            image: settings.image,
            network: Option.getOrNull(settings.network),
            firewall: Option.getOrNull(settings.firewall),
            sshKey: settings.sshKey,
            sshUser: settings.sshUser,
            labels: settings.labels,
            apiKeys: settings.apiKeys,
          })
        : settings.provider === "boxd"
          ? BoxdProvisionerView.make({
              tokenEnv: settings.tokenEnv,
              endpoint: Option.getOrNull(settings.endpoint),
              region: Option.getOrNull(settings.region),
              size: Option.getOrNull(settings.size),
              snapshot: settings.snapshot,
              isolated: settings.isolated,
              managedSignIns: settings.managedSignIns,
              egress: Option.getOrNull(settings.egress),
              apiKeys: settings.apiKeys,
            })
          : BoatProvisionerView.make({
              tokenEnv: settings.tokenEnv,
              size: settings.size,
              apiKeys: settings.apiKeys,
            }),
  });
