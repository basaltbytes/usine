import {
  admitBrain,
  AdmissionContext,
  codingAgent,
  type HarnessCatalog,
  type HarnessDescriptor,
} from "@usine/agents/harness";
import { unreachableHost } from "../../child-command.ts";
import { machineShellOf, type RemoteCommands } from "../../remote/commands.ts";
import type { BrainSpec } from "@usine/core/agent/brain";
import { HarnessUnavailableError } from "@usine/core/agent/capability";
import { Array as Arr, DateTime, Effect, Option, Duration, Result } from "effect";
import {
  HarnessProgress,
  MachineCheck,
  WorkerCapabilityError,
  type ExecutorError,
  type PreflightImage,
  type PreflightReport,
} from "../../executor.ts";
import { type FinishedChecks, keepingProgress } from "../../harness-preflight.ts";
import { gatewayHolds, provisionedApiKey } from "../api-keys.ts";
import {
  hasBoxdManagedSignIns,
  machineReuseOf,
  type SshMachine,
  type SshWorkerAddress,
} from "../model.ts";
import type { SshWorkerEntry } from "../workers.ts";

/** The machine preflight of `sshMachinePreflightFor`. */
export type VerifyMachine = (
  machine: SshMachine,
  brains: ReadonlyArray<BrainSpec>,
  maxConcurrentAttempts: number,
  image: PreflightImage,
  decisions: ReadonlyArray<BrainSpec>,
  finished: FinishedChecks,
) => Effect.Effect<PreflightReport, ExecutorError>;

/**
 * Returns the error for the first brain in `brains` that can't authenticate on a provisioned
 * machine: one whose model's provider credential is neither at the Gateway nor in the
 * provisioner's `api_keys`, unless the worker opts into boxd-managed sign-ins and the harness
 * supports `host-login`.
 */
export const harnessCredentialGap = (
  catalog: HarnessCatalog,
  entry: SshWorkerEntry,
  brains: ReadonlyArray<BrainSpec>,
): Option.Option<WorkerCapabilityError> => {
  const worker = entry.address.name;
  const managedSignIns = hasBoxdManagedSignIns(entry.address);
  const noGateway = "A subscription login needs a gateway, which this worker doesn't have.";
  const missing = ({ label, providers: listed }: HarnessDescriptor, brain: BrainSpec) => {
    // The provider of the brain's model, or every provider for a model that names none.
    const providers = Option.match(catalog.modelProvider(brain), {
      onNone: () => listed,
      onSome: (provider) => [provider],
    });
    const head = `${label} on provisioned worker "${worker}" has no credential, because provisioned machines have no stored login.`;
    const keys = providers.map(({ id }) => `provisioner.api_keys.${id}`).join(" or ");
    return Option.isSome(entry.gateway)
      ? `${head} Add ${providers.map(({ slot }) => slot).join(" or ")} to the gateway's llm_providers, with a subscription credential or an API key on the gateway, or set ${keys}.`
      : `${head} Set ${keys}. ${noGateway}`;
  };
  for (const brain of Arr.dedupe(brains)) {
    const harness = brain.harness;
    const heldByGateway = gatewayHolds(catalog, entry.gateway, brain);
    const hasApiKey = Option.isSome(provisionedApiKey(catalog, entry, brain));
    const credential = heldByGateway
      ? "gateway"
      : hasApiKey || !managedSignIns
        ? "api-key"
        : "host-login";
    const admitted = admitBrain(
      catalog,
      codingAgent,
      brain,
      AdmissionContext.make({
        placement: "container",
        credential,
      }),
    );
    if (Result.isFailure(admitted))
      return Option.some(
        WorkerCapabilityError.make({
          worker,
          capability: "toolchain",
          message: admitted.failure.message,
          cause: admitted.failure,
        }),
      );
    if (heldByGateway || hasApiKey || managedSignIns) continue;
    const message = Option.match(catalog.get(harness), {
      onNone: () => `No provisioned worker credential for harness "${harness}".`,
      onSome: (descriptor) =>
        Option.isNone(descriptor.worker.credential)
          ? `${descriptor.label} on provisioned worker "${worker}" has no credential route for an API key or gateway.`
          : missing(descriptor, brain),
    });
    return Option.some(
      WorkerCapabilityError.make({
        worker,
        capability: "harness-login",
        message,
        cause: HarnessUnavailableError.make({ harness, capability: "login", message }),
      }),
    );
  }
  return Option.none();
};

export const machineChecksFor = (verify: VerifyMachine) => {
  const checkedOn = new WeakMap<SshWorkerAddress, number>();
  /**
   * Checks every reused machine before assignment; single-use machines use the configured interval.
   * Container limits always apply to one attempt per machine.
   */
  const checkMachine = Effect.fn("SshExecutor.checkMachine")(function* (
    machine: SshMachine,
    brains: ReadonlyArray<BrainSpec>,
    decisions: ReadonlyArray<BrainSpec>,
  ) {
    const worker = machine.address.name;
    yield* Effect.annotateCurrentSpan({ worker, host: machine.shell.destination });
    const checkStartedAt = yield* DateTime.now;
    const now = DateTime.toEpochMillis(checkStartedAt);
    const last = checkedOn.get(machine.address);
    const provisioner = machine.address.machine;
    if (provisioner._tag !== "Provisioned")
      return yield* Effect.die(new Error("expected a provisioned machine"));
    if (
      Option.isNone(machineReuseOf(provisioner.provisioner)) &&
      last !== undefined &&
      now - last < provisioner.provisioner.timings.machineCheckInterval * 1000
    ) {
      yield* Effect.logInfo("Skipping the machine check: its interval has not elapsed", {
        worker,
        lastCheckedAt: last,
        machineCheckInterval: provisioner.provisioner.timings.machineCheckInterval,
      });
      return Option.none<MachineCheck>();
    }
    yield* Effect.logInfo(
      "Checking a provisioned Worker machine: Git, memory, the Gateway, the container runtime, the container limits, and the harnesses",
      { worker, host: machine.shell.destination, brains: brains.length },
    );
    const report = yield* keepingProgress((finished) =>
      verify(machine, brains, 1, "pull", decisions, finished).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(provisioner.provisioner.timings.sshWait),
          orElse: () =>
            Effect.fail(
              WorkerCapabilityError.make({
                worker,
                capability: "machine",
                message: "Machine preflight timed out",
                cause: new Error("machine preflight timeout"),
              }),
            ),
        }),
      ),
    ).pipe(
      Effect.catchTags({
        ExecutorOperationError: (error) =>
          Effect.fail(
            WorkerCapabilityError.make({
              worker,
              capability: "machine",
              message: `The check of the new machine of worker "${worker}" couldn't run: ${error.message}`,
              progress: error.progress,
              cause: error,
            }),
          ),
        CredentialUnavailableError: (error) =>
          Effect.fail(
            WorkerCapabilityError.make({
              worker,
              capability: "credentials",
              message: error.message,
              cause: error,
            }),
          ),
      }),
    );
    if (Option.isSome(machineReuseOf(provisioner.provisioner)) && Option.isSome(report.degraded))
      return yield* WorkerCapabilityError.make({
        worker,
        capability: "container",
        message: "Machine reuse requires container isolation",
        progress: Option.some(
          HarnessProgress.make({
            passed: brains,
            decisions,
            failed: Option.none(),
            models: report.models,
          }),
        ),
        cause: new Error(report.degraded.value),
      });
    const checkFinishedAt = yield* DateTime.now;
    const checkedAt = DateTime.toEpochMillis(checkFinishedAt);
    checkedOn.set(machine.address, checkedAt);
    return Option.some(
      MachineCheck.make({
        brains,
        decisions,
        containerLimits: report.containerLimits,
        findings: report.findings,
        gatewayUpgrade: report.gatewayUpgrade,
        models: report.models,
      }),
    );
  });

  return { check: checkMachine };
};

/**
 * A script that waits for cloud-init to finish, if the machine has it, creates the Worker root
 * `$1`, and waits up to a minute for the container runtime to answer, if the machine has it.
 */
const READY_SCRIPT = String.raw`
if command -v cloud-init >/dev/null 2>&1; then cloud-init status --wait >/dev/null 2>&1 || true; fi
mkdir -p "$1" || exit 1
runtime=docker
if [ -f /etc/usine/container-runtime ]; then runtime=$(cat /etc/usine/container-runtime)
elif command -v podman >/dev/null 2>&1; then runtime=podman; fi
case "$runtime" in podman|docker) ;; *) exit 1 ;; esac
if command -v "$runtime" >/dev/null 2>&1; then
  tries=0
  until "$runtime" info >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -ge 30 ] && break
    sleep 2
  done
fi
`.trim();

/** Waits until the machine answers through its remote shell and runs `READY_SCRIPT`. */
export const awaitMachineShell = Effect.fn("SshExecutor.awaitMachineShell")(function* (
  commands: RemoteCommands,
  interval: Effect.Effect<void>,
  machine: SshMachine,
) {
  const worker = machine.address.name;
  const host = machine.shell.destination;
  yield* Effect.annotateCurrentSpan({ worker, host });
  const shell = machineShellOf(machine.shell, 10);
  let tries = 0;
  while (true) {
    tries += 1;
    const answered = yield* commands
      .inspect("prepare", shell, "sh", ["-c", READY_SCRIPT, "sh", machine.address.root])
      .pipe(
        Effect.map((result) => Result.succeed(result)),
        Effect.catchIf(unreachableHost, (error) => Effect.succeed(Result.fail(error.message))),
      );
    if (Result.isSuccess(answered)) {
      const result = answered.success;
      if (result.exitCode === 0) {
        yield* Effect.logInfo("The new machine answers through its remote shell", {
          worker,
          host,
          tries,
        });
        return;
      }
      return yield* WorkerCapabilityError.make({
        worker,
        capability: "machine",
        message: `The new machine of worker "${worker}" at ${host} can't create the root ${machine.address.root}`,
        cause: new Error(result.stderr.trim() || `exit code ${String(result.exitCode)}`),
      });
    }
    yield* Effect.logDebug("The new machine doesn't answer through its remote shell yet", {
      worker,
      host,
      tries,
      message: answered.failure,
    });
    yield* interval;
  }
});
