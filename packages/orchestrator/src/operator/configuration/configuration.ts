import { SupervisorEvents } from "../../conversation/events/events.ts";
import {
  AccessScope,
  RequestPermissions,
  InstanceScope,
  ProjectScope,
  permits,
} from "@usine/core/access";
import { StreamName } from "@usine/core/plugin";
import { visibleRepository, visibleLoop } from "../access.ts";
import { loopStateCan, workerStateCan } from "../can.ts";
import { LoopName, OutcomeName } from "@usine/core/loop";
import { type ManagedRepo, type Worker } from "@usine/config/factory";
import { InstancePath } from "@usine/config/file";
import { type LoadedInstance, loopTargets } from "@usine/config/instance";
import { canonicalLabelName, GitHubLabelName } from "@usine/core/label";
import { loopPath } from "@usine/config/loop";
import { boardRepositories, matchesLoop, repositoryProject } from "@usine/config/project";
import type { EnginePersistenceError } from "@usine/engine/engine";
import { LoopControl } from "@usine/engine/loop-control";
import { RepositoryLabelProjectionReader } from "@usine/engine/repository-label-projection";
import { Context, DateTime, Effect, Layer, Option, Result, Schema, Struct } from "effect";
import { admitSupervisor, catalog } from "@usine/agents/harness";
import { SupervisorPlacement, supervisorUnavailable } from "@usine/agents/supervisor";
import { brainView } from "@usine/api/brain";
import { LabelPreflightFinding } from "@usine/api/needs";
import { SourceFailures } from "../../plugins/source/failures.ts";
import { labelPreflightFindings } from "../label-findings.ts";
import { gitHubPluginName } from "@usine/github/items";
import { lastHintAt, SourceStatus } from "../../plugins/source/status.ts";
import { WorkerStatus } from "../../worker-status.ts";
import { machineView, provisioningPauseView, provisionerView } from "../machines/projection.ts";
import {
  AgentFileView,
  ConfigurationView,
  ContainerView,
  GatewayView,
  HarnessPreflightView,
  InvalidAgentView,
  LabelLaneSourceView,
  LabelStateView,
  LaneConfigurationView,
  LoopFileView,
  LoopLabelsView,
  LoopOutcomeView,
  LoopSelectorView,
  QuarantinedLoopView,
  RemovedWorkerView,
  RepositoryConfigurationView,
  SettingsView,
  StateLaneSourceView,
  WorkerConfigurationView,
  WorkerSlotsView,
} from "@usine/api/configuration";
import { agentModelWarnings } from "./model-warnings.ts";
import { checkView } from "./projection.ts";

const fileStem = (file: InstancePath): string => {
  const name = file.slice(file.lastIndexOf("/") + 1).replace(/\.md$/u, "");
  return name === "" ? file : name;
};

/** The fields of a stored rule that its view shows, each read on its own. */
const storedRuleField = {
  stream: Schema.decodeUnknownOption(Schema.Struct({ trigger: Schema.Struct({ on: StreamName }) })),
  scope: Schema.decodeUnknownOption(Schema.Struct({ scope: AccessScope })),
  paused: Schema.decodeUnknownOption(Schema.Struct({ paused: Schema.Boolean })),
};

/** Returns the view of a rule that isn't loaded, with a default for a field that doesn't decode. */
const quarantinedRuleView = ({
  entity: { key, value },
  error,
}: LoadedInstance["quarantinedRules"][number]): ConfigurationView["rules"][number] => ({
  name: key.identifier,
  stream: Option.match(storedRuleField.stream(value), {
    onNone: () => StreamName.make("unknown"),
    onSome: ({ trigger }) => trigger.on,
  }),
  scope: Option.match(storedRuleField.scope(value), {
    onNone: () => InstanceScope.make(),
    onSome: ({ scope }) => scope,
  }),
  paused: Option.match(storedRuleField.paused(value), {
    onNone: () => true,
    onSome: ({ paused }) => paused,
  }),
  active: false,
  quarantine: error,
});

const workerConnection = (worker: Worker) =>
  worker.kind === "ssh"
    ? {
        destination: Option.getOrNull(worker.destination),
        provisioner: provisionerView(worker),
        port: Option.getOrNull(worker.port),
        identityFile: Option.getOrNull(worker.identityFile),
        root: worker.root,
        gateway: Option.match(worker.gateway, {
          onNone: () => null,
          onSome: (gateway) =>
            GatewayView.make({
              domain: gateway.domain,
              destination: gateway.destination,
              adminPort: gateway.adminPort,
              adminTokenEnv: gateway.adminTokenEnv,
              llmProviders: gateway.llmProviders,
            }),
        }),
        container: ContainerView.make({
          image: Option.getOrNull(worker.container.image),
          cpus: Option.getOrNull(worker.container.cpus),
          memoryMib: Option.getOrNull(worker.container.memoryMib),
          pids: Option.getOrNull(worker.container.pids),
          shmSizeMib: Option.getOrNull(worker.container.shmSizeMib),
          tmpfsSizeMib: Option.getOrNull(worker.container.tmpfsSizeMib),
        }),
      }
    : {
        destination: null,
        provisioner: null,
        port: null,
        identityFile: null,
        root: null,
        gateway: null,
        container: null,
      };

const makeOperatorConfiguration = Effect.gen(function* () {
  const events = yield* Effect.serviceOption(SupervisorEvents);
  const controls = yield* LoopControl;
  const placement = yield* SupervisorPlacement;
  const repositoryLabels = yield* RepositoryLabelProjectionReader;
  // Without sources, as in setup mode, no plugin reports a label it couldn't create.
  const sourceFailures = yield* Effect.serviceOption(SourceFailures);
  const readFindings = Option.match(sourceFailures, {
    onNone: () => Effect.succeed<ReadonlyArray<LabelPreflightFinding>>([]),
    onSome: ({ current }) => Effect.map(current, labelPreflightFindings),
  });
  const status = yield* SourceStatus;
  const workerStatus = yield* WorkerStatus;

  const repositoryView = Effect.fn("OperatorConfiguration.repository")(function* (
    instance: LoadedInstance,
    repository: ManagedRepo,
    findings: ReadonlyArray<LabelPreflightFinding>,
  ) {
    const projection = yield* repositoryLabels.get(repository.name);
    const catalog = Option.map(
      projection,
      ({ labels }) => new Map(labels.map((label) => [canonicalLabelName(label.name), label])),
    );
    const declaredLabels = Option.match(repositoryProject(instance.config, repository.name), {
      onNone: () => [],
      onSome: ({ labels }) => labels,
    });
    const declared = new Map(
      declaredLabels.map((label) => [canonicalLabelName(label.name), label]),
    );
    const labelState = (name: GitHubLabelName) => {
      const key = canonicalLabelName(name);
      const found = Option.flatMap(catalog, (labels) => Option.fromNullishOr(labels.get(key)));
      const authored = declared.get(key);
      return LabelStateView.make({
        name,
        onGitHub: Option.match(catalog, { onNone: () => null, onSome: () => Option.isSome(found) }),
        color: Option.getOrNull(
          Option.orElse(
            Option.flatMap(found, ({ color }) => color),
            () => Option.flatMap(Option.fromNullishOr(authored), ({ color }) => color),
          ),
        ),
        description: Option.getOrNull(
          Option.orElse(
            Option.flatMap(found, ({ description }) => description),
            () => Option.flatMap(Option.fromNullishOr(authored), ({ description }) => description),
          ),
        ),
        declared: authored !== undefined,
        failure:
          findings.find(
            (finding) =>
              finding.repository === repository.name && canonicalLabelName(finding.label) === key,
          ) ?? null,
      });
    };
    return RepositoryConfigurationView.make({
      name: repository.name,
      tags: repository.tags,
      lanes: (
        boardRepositories(instance.config).find(({ name }) => name === repository.name)?.lanes ?? []
      ).map((lane) =>
        LaneConfigurationView.make({
          name: lane.name,
          sources: lane.sources.map((source) =>
            "label" in source
              ? LabelLaneSourceView.make({ label: labelState(source.label) })
              : StateLaneSourceView.make({ state: source.state }),
          ),
        }),
      ),
      declaredLabels: declaredLabels.map(({ name }) => labelState(name)),
      loops: instance.loops
        .filter((loop) => matchesLoop(instance.config, loop, repository))
        .map(({ name }) => name),
    });
  });

  const view = Effect.fn("OperatorConfiguration.view")(function* (instance: LoadedInstance) {
    const { config } = instance;
    const [states, findings, slots, preflights, imageDigests, inFlight, pauses, checking] =
      yield* Effect.all(
        [
          controls.states,
          readFindings,
          workerStatus.slots,
          workerStatus.preflights,
          workerStatus.imageDigests,
          workerStatus.machines,
          workerStatus.provisioning,
          workerStatus.checking,
        ] as const,
        { concurrency: "unbounded" },
      );
    const paused = new Set(states.filter((state) => state.paused).map((state) => state.loop));
    const repositories = yield* Effect.forEach(
      config.repos,
      (repository) => repositoryView(instance, repository, findings),
      { concurrency: 4 },
    );
    const undeclared = (
      loop: LoopName,
      tag: "UndeclaredTriggerLabelWarning" | "UndeclaredLabelChangeWarning",
    ) =>
      instance.warnings.flatMap((warning) =>
        warning._tag === tag && warning.loop === loop ? [warning.label] : [],
      );
    const loops = instance.loops.map((loop) =>
      LoopFileView.make({
        name: loop.name,
        file: loopPath(loop.name),
        stream: loop.trigger.on,
        condition: loop.trigger.if ?? null,
        label: loop.trigger.label,
        without: loop.trigger.without,
        settings: loop.trigger.settings,
        backfill: loop.trigger.backfill ?? null,
        selector: Option.match(loop.selector, {
          onNone: () => null,
          onSome: ({ repos, tags }) =>
            LoopSelectorView.make({
              repos: Option.getOrNull(repos),
              tags: Option.getOrNull(tags),
            }),
        }),
        repositories: config.repos
          .filter((repository) => matchesLoop(instance.config, loop, repository))
          .map(({ name }) => name),
        approval: loop.approval,
        maxCycles: loop.maxCycles,
        ...Struct.pick(loop, ["item"]),
        permissions: loop.permissions,
        priority: Option.getOrNull(loop.priority),
        check: Option.getOrNull(loop.check),
        step: loop.step,
        agent: loop.agent,
        workers: Option.getOrNull(loop.workers),
        prompt: loop.body,
        paused: paused.has(loop.name),
        undeclaredLabels: undeclared(loop.name, "UndeclaredTriggerLabelWarning"),
        labels: Option.getOrNull(
          Option.map(loop.labels, ({ onStart, onQuestion, onBlocked, outcomes }) =>
            LoopLabelsView.make({
              onStart: Option.getOrNull(onStart),
              onQuestion: Option.getOrNull(onQuestion),
              onBlocked: Option.getOrNull(onBlocked),
              outcomes: Object.entries(Option.getOrElse(outcomes, () => ({}))).map(
                ([name, { when, add, remove }]) =>
                  LoopOutcomeView.make({ name: OutcomeName.make(name), when, add, remove }),
              ),
            }),
          ),
        ),
        undeclaredLabelChanges: undeclared(loop.name, "UndeclaredLabelChangeWarning"),
        can: loopStateCan({ name: loop.name, paused: paused.has(loop.name) }),
      }),
    );
    const targets = loopTargets(instance);
    const agents = instance.agents.map((file) =>
      AgentFileView.make({
        name: file.name,
        file: InstancePath.make(`agents/${file.name}.md`),
        ...brainView(file),
        persona: file.persona,
        loops: instance.loops.filter(({ agent }) => agent === file.name).map(({ name }) => name),
        workers: Option.getOrNull(file.workers),
        modelWarnings: agentModelWarnings(file, config.workers, preflights, targets),
      }),
    );
    const slotsBy = new Map(slots.map((slot) => [slot.worker, slot]));
    const preflightBy = new Map(preflights.map((preflight) => [preflight.worker, preflight]));
    const declaredWorkers = new Set(config.workers.map(({ name }) => name));
    const workers = config.workers.map((worker) => {
      const slot = slotsBy.get(worker.name);
      const preflight = preflightBy.get(worker.name);
      return WorkerConfigurationView.make({
        name: worker.name,
        preflightRunning: checking.has(worker.name),
        kind: worker.kind,
        maxConcurrentAttempts: worker.maxConcurrentAttempts,
        paused: worker.paused,
        ...workerConnection(worker),
        slots:
          slot === undefined
            ? null
            : WorkerSlotsView.make({ capacity: slot.capacity, leased: slot.leased }),
        prerequisites:
          preflight === undefined
            ? null
            : Option.getOrNull(Option.map(preflight.prerequisites, checkView)),
        harnesses: (preflight?.harnesses ?? []).map(({ harness, check }) =>
          HarnessPreflightView.make({ harness, check: checkView(check) }),
        ),
        imageDigest: imageDigests.get(worker.name) ?? null,
        containerLimits:
          preflight === undefined ? null : Option.getOrNull(preflight.containerLimits),
        findings: preflight?.findings ?? [],
        can: workerStateCan({
          name: worker.name,
          preflightRunning: checking.has(worker.name),
          leased: Option.map(Option.fromUndefinedOr(slot), ({ leased }) => leased),
        }),
        machines: inFlight.filter((machine) => machine.worker === worker.name).map(machineView),
        provisioning: Option.getOrNull(
          Option.map(
            Option.fromNullishOr(pauses.find((pause) => pause.worker === worker.name)),
            provisioningPauseView,
          ),
        ),
      });
    });
    const { settings, tracing } = config;
    const gitHubStatus = yield* status.report(gitHubPluginName);
    const lastHint = lastHintAt(gitHubStatus);
    const unavailable = Option.isSome(settings.supervisor)
      ? yield* supervisorUnavailable(placement, settings.supervisor.value)
      : Option.none();
    const active = Option.isSome(events) ? yield* events.value.active(config, placement) : [];
    const configuration = ConfigurationView.make({
      supervisorEventTurnsToday: Option.isSome(events) ? yield* events.value.journal.count : 0,
      rules: [
        ...config.rules.map((rule) => ({
          name: rule.name,
          stream: rule.trigger.on,
          scope: rule.scope,
          paused: rule.paused,
          active: active.some((entry) => entry.rule.name === rule.name),
        })),
        ...instance.quarantinedRules.map(quarantinedRuleView),
      ],
      bindings: config.bindings,
      projects: config.projects,
      loops,
      quarantinedLoops: instance.quarantinedLoops.map((loop) =>
        QuarantinedLoopView.make({
          name:
            loop._tag === "QuarantinedStoredLoop"
              ? loop.entity.key.identifier
              : fileStem(loop.file),
          file: loop.file,
          error: loop.error,
        }),
      ),
      agents,
      invalidAgents: instance.invalidAgents.map(({ file, error }) =>
        InvalidAgentView.make({ name: fileStem(file), file, error }),
      ),
      workers,
      removedWorkers: slots
        .filter(({ worker, leased }) => !declaredWorkers.has(worker) && leased > 0)
        .map(({ worker, leased }) => RemovedWorkerView.make({ name: worker, running: leased })),
      repositories,
      settings: SettingsView.make({
        ciPollInterval: settings.ciPollInterval,
        maxChildren: settings.maxChildren,
        maxAttemptMinutes: Option.getOrNull(settings.maxAttemptMinutes),
        maxAttemptTokens: Option.getOrNull(settings.maxAttemptTokens),
        maxBackgroundWaitMinutes: Option.getOrNull(settings.maxBackgroundWaitMinutes),
        maxReattachMinutes: Option.getOrNull(settings.maxReattachMinutes),
        allowUsageCredits: settings.allowUsageCredits,
        repositoryTrust: settings.repositoryTrust,
        outputRetentionDays: Option.getOrNull(settings.outputRetentionDays),
        webPages: settings.webPages,
        supervisorPlacement: placement.kind,
        supervisor: Option.match(settings.supervisor, {
          onNone: () => null,
          onSome: (brain) => ({
            ...brainView(brain),
            ownTools: Result.match(admitSupervisor(catalog, brain, "gateway"), {
              onFailure: () => null,
              onSuccess: ({ ownToolsKept }) => Option.getOrNull(ownToolsKept),
            }),
            unavailable: Option.getOrNull(Option.map(unavailable, ({ message }) => message)),
          }),
        }),
        operator: Option.getOrNull(config.operator),
        lastHintAt: Option.getOrNull(Option.map(lastHint, DateTime.formatIso)),
        tracing: Option.match(tracing, {
          onNone: () => null,
          onSome: ({ otlpUrl, serviceName }) => ({ otlpUrl: otlpUrl.href, serviceName }),
        }),
      }),
    });
    yield* Effect.logDebug("Read the configuration view", {
      loops: loops.length,
      quarantinedLoops: configuration.quarantinedLoops.length,
      agents: agents.length,
      agentsWithModelWarnings: agents.filter(({ modelWarnings }) => modelWarnings.length > 0)
        .length,
      invalidAgents: configuration.invalidAgents.length,
      workers: workers.length,
      runningWorkers: slots.length,
      repositories: repositories.length,
    });
    const grants = yield* RequestPermissions;
    if (permits(grants, "admin", InstanceScope.make())) return configuration;
    return ConfigurationView.make({
      ...configuration,
      bindings: [],
      rules: [],
      supervisorEventTurnsToday: 0,
      workers: [],
      removedWorkers: [],
      invalidAgents: [],
      quarantinedLoops: [],
      projects: configuration.projects.filter(({ id }) =>
        permits(grants, "read", ProjectScope.make({ project: id })),
      ),
      repositories: configuration.repositories.filter(({ name }) =>
        visibleRepository(instance, grants, name),
      ),
      // Only an instance admin sees the names of Workers, in targets and in model warnings.
      loops: configuration.loops
        .filter(({ name }) => visibleLoop(grants, name))
        .map((loop) => LoopFileView.make({ ...loop, workers: null })),
      agents: configuration.agents.map((agent) =>
        AgentFileView.make({
          ...agent,
          loops: agent.loops.filter((name) => visibleLoop(grants, name)),
          workers: null,
          modelWarnings: [],
        }),
      ),
    });
  });

  return { view } as const;
});

/**
 * The operator's view of the parsed instance folder and its runtime state. Reads only memory and
 * the runtime store, never the files.
 */
export class OperatorConfiguration extends Context.Service<
  OperatorConfiguration,
  {
    /**
     * Returns the instance's configuration view with runtime state. Contains no secrets: a
     * Gateway's admin token appears only as its environment variable name.
     */
    readonly view: (
      instance: LoadedInstance,
    ) => Effect.Effect<ConfigurationView, EnginePersistenceError>;
  }
>()("@usine/orchestrator/operator/configuration/configuration/OperatorConfiguration") {
  /**
   * Provides configuration views using worker status, stored labels, loop control, and trigger
   * status.
   */
  static readonly layer = Layer.effect(OperatorConfiguration, makeOperatorConfiguration);
}
