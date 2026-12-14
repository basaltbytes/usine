import type { CallEffect } from "@usine/core/permission-request";
import type { ItemKey } from "@usine/core/item";
import { gitHubItemKey } from "@usine/github/item";
import { type WorkflowRerun } from "@usine/core/ci";
import { type AttentionKey } from "@usine/core/attention";
import { type AccessScope, InstanceScope } from "@usine/core/access";
import type { CycleBudgetAskId } from "@usine/core/cycle-budget";
import type { LoopName } from "@usine/core/loop";
import type { PluginName } from "@usine/core/plugin";
import type { RepositoryName } from "@usine/core/repository";
import { RunAgainResult } from "@usine/core/run/again";
import type { RunId } from "@usine/core/run";
import type { WorkerName } from "@usine/core/worker";
import { Effect, Option, Schema } from "effect";
import { type BoardMove, type CreateIssue, CreatedIssue } from "@usine/api/board";
import type { PullRequestMerge } from "@usine/api/task";

/**
 * The input that decides the target of each write operation: the operations of the operator group
 * that need `operate` or `admin`, and the merge, which needs `maintain`. The configuration editor
 * states the rule of the configuration writes, which need `maintain`.
 */
export interface WriteInputs {
  readonly approve: RunId;
  readonly retry: RunId;
  readonly cancel: RunId;
  readonly resolveFailure: RunId;
  readonly applyCiLabels: RunId;
  readonly rerunWorkflow: WorkflowRerun;
  readonly retryEffect: RunId;
  readonly pickOutcome: RunId;
  readonly editAndRetry: RunId;
  readonly retryWithCurrentAgent: RunId;
  readonly runAgain: RunId;
  readonly intervene: RunId;
  readonly createIssue: CreateIssue;
  readonly moveProjectItem: BoardMove;
  readonly moveBoardItem: BoardMove;
  readonly mergePullRequest: PullRequestMerge;
  /** Project-qualified, or a short name while it is unique. */
  readonly pause: LoopName;
  readonly unpause: LoopName;
  readonly pauseProjectLoop: LoopName;
  readonly unpauseProjectLoop: LoopName;
  readonly resetCycleBudget: CycleBudgetAskId;
  readonly dismissNeed: AttentionKey;
  readonly undoDismissNeed: AttentionKey;
  readonly runWorkerPreflight: WorkerName;
  readonly discardLeftovers: WorkerName;
  readonly runPluginPreflight: PluginName;
  readonly upgradeStatus: void;
  readonly checkUpgrade: void;
  readonly cancelUpgrade: void;
  readonly requestUpgrade: void;
  readonly workers: void;
  readonly configurationRepositories: void;
  readonly checkGitHubAccess: void;
  readonly githubAccess: void;
}

export type WriteOperation = keyof WriteInputs;

/** A write operation with its input. */
export type WriteRequest<K extends WriteOperation = WriteOperation> = {
  [P in K]: { readonly operation: P; readonly input: WriteInputs[P] };
}[K];

/** What each lookup of `WriteTargets` fails with. */
export interface TargetErrors {
  readonly run: unknown;
  readonly repository: unknown;
  readonly loop: unknown;
  readonly cycleBudgetAsk: unknown;
}

/** Every lookup fails with `E`. */
export type SameTargetErrors<E> = { readonly [K in keyof TargetErrors]: E };

/** How the Operator finds the targets of write operations; `E` is what each lookup fails with. */
export interface WriteTargets<E extends TargetErrors> {
  /** The scope of the run's repository. */
  readonly run: (
    runId: RunId,
  ) => Effect.Effect<
    { readonly scope: AccessScope; readonly ciItem: Option.Option<ItemKey> },
    E["run"]
  >;
  readonly repository: (repository: RepositoryName) => Effect.Effect<AccessScope, E["repository"]>;
  /** The loop that `loop` names, project-qualified, and its scope. */
  readonly loop: (
    loop: LoopName,
  ) => Effect.Effect<{ readonly loop: LoopName; readonly scope: AccessScope }, E["loop"]>;
  /** The scope of the ask's repository. */
  readonly cycleBudgetAsk: (
    askId: CycleBudgetAskId,
  ) => Effect.Effect<AccessScope, E["cycleBudgetAsk"]>;
}

/** The lookup of `WriteTargets` that finds each write operation's target; `never` for none. */
export interface WriteLookups {
  readonly approve: "run";
  readonly retry: "run";
  readonly cancel: "run";
  readonly resolveFailure: "run";
  readonly applyCiLabels: "run";
  readonly rerunWorkflow: "repository";
  readonly retryEffect: "run";
  readonly pickOutcome: "run";
  readonly editAndRetry: "run";
  readonly retryWithCurrentAgent: "run";
  readonly runAgain: "run";
  readonly intervene: "run";
  readonly createIssue: "repository";
  readonly moveProjectItem: "repository";
  readonly moveBoardItem: "repository";
  readonly mergePullRequest: "repository";
  readonly pause: "loop";
  readonly unpause: "loop";
  readonly pauseProjectLoop: "loop";
  readonly unpauseProjectLoop: "loop";
  readonly resetCycleBudget: "cycleBudgetAsk";
  readonly dismissNeed: never;
  readonly undoDismissNeed: never;
  readonly runWorkerPreflight: never;
  readonly discardLeftovers: never;
  readonly runPluginPreflight: never;
  readonly upgradeStatus: never;
  readonly checkUpgrade: never;
  readonly cancelUpgrade: never;
  readonly requestUpgrade: never;
  readonly workers: never;
  readonly configurationRepositories: never;
  readonly checkGitHubAccess: never;
  readonly githubAccess: never;
}

/** A write operation's target as the Operator found it. */
export interface FoundTarget<Input> {
  /** The target in words, such as `run 4f2c`. */
  readonly target: string;
  readonly effects: ReadonlyArray<CallEffect> | { readonly workflow: WorkflowRerun };
  /** Where the operation checks its permission. */
  readonly scope: AccessScope;
  /** The input as resolved, such as a short loop name qualified with its project. */
  readonly input: Input;
}

/** Whether a standing grant can cover the calls of an operation that needs more than `read`. */
export interface GrantStatement {
  /**
   * Whether a standing grant can cover a call of the operation in a project. `false` for an
   * operation that a member allows only once, such as publishing an issue or sending free text
   * to a coding agent. A call outside a project is never grantable.
   */
  readonly grantable: boolean;
}

/**
 * The minimum permission of a write operation, how its input gives its target with the lookup
 * `Lookup` of `WriteTargets`, and whether a standing grant can cover its calls.
 */
interface WriteDeclaration<Input, Lookup extends keyof TargetErrors> extends GrantStatement {
  /** Decodes a target whose identity is known only after the operation succeeds. */
  readonly created?: (response: string) => Effect.Effect<CallEffect, Schema.SchemaError>;
  readonly permission: "operate" | "maintain" | "admin";
  readonly resolve: <E extends TargetErrors>(
    input: Input,
    targets: WriteTargets<E>,
  ) => Effect.Effect<FoundTarget<Input>, E[Lookup]>;
}

/** A write declaration without the grant statement, which each operation states itself. */
type WriteResolver<Input, Lookup extends keyof TargetErrors> = Omit<
  WriteDeclaration<Input, Lookup>,
  "grantable"
>;

const instanceTarget = (target: string) => ({ target, scope: InstanceScope.make() });

const runTarget = (
  effects: (runId: RunId, ciItem: Option.Option<ItemKey>) => ReadonlyArray<CallEffect>,
): WriteResolver<RunId, "run"> => ({
  permission: "operate",
  resolve: (runId, targets) =>
    Effect.map(targets.run(runId), ({ scope, ciItem }) => ({
      target: `run ${runId}`,
      scope,
      input: runId,
      effects: effects(runId, ciItem),
    })),
});
const run = runTarget((id) => [{ kind: "run", id }]);

const boardMove: WriteResolver<BoardMove, "repository"> = {
  permission: "operate",
  resolve: (move, targets) =>
    Effect.map(targets.repository(move.repository), (scope) => ({
      target: `${move.repository}#${move.item}`,
      scope,
      input: move,
      effects: [{ kind: "item", id: gitHubItemKey(move.repository, move.item) }],
    })),
};

const pullRequestMerge: WriteResolver<PullRequestMerge, "repository"> = {
  permission: "maintain",
  resolve: (merge, targets) =>
    Effect.map(targets.repository(merge.repository), (scope) => ({
      target: `${merge.repository}#${merge.pullRequest} at ${merge.head.slice(0, 7)}`,
      scope,
      input: merge,
      effects: [{ kind: "item", id: gitHubItemKey(merge.repository, merge.pullRequest) }],
    })),
};

const loop: WriteResolver<LoopName, "loop"> = {
  permission: "operate",
  resolve: (requested, targets) =>
    Effect.map(targets.loop(requested), ({ loop: resolved, scope }) => ({
      target: `loop ${resolved}`,
      scope,
      input: resolved,
      effects: [],
    })),
};

const attention: WriteResolver<AttentionKey, never> = {
  permission: "admin",
  resolve: (key) =>
    Effect.succeed({
      ...instanceTarget(`attention item ${key.id}`),
      input: key,
      effects: [{ kind: "need", key }],
    }),
};

const worker: WriteResolver<WorkerName, never> = {
  permission: "admin",
  resolve: (name) =>
    Effect.succeed({
      ...instanceTarget(`worker ${name}`),
      input: name,
      effects: [{ kind: "worker", id: name }],
    }),
};

const plugin: WriteResolver<PluginName, never> = {
  permission: "admin",
  resolve: (name) =>
    Effect.succeed({
      ...instanceTarget(`plugin ${name}`),
      input: name,
      effects: [{ kind: "source", id: name }],
    }),
};

const instance: WriteResolver<void, never> = {
  permission: "admin",
  resolve: (input) => Effect.succeed({ ...instanceTarget("the instance"), input, effects: [] }),
};

/** The declaration of each write operation. */
type WriteDeclarations = {
  readonly [K in WriteOperation]: WriteDeclaration<WriteInputs[K], WriteLookups[K]>;
};

export const writeDeclarations: WriteDeclarations = {
  approve: { ...run, grantable: true },
  retry: { ...run, grantable: true },
  cancel: { ...run, grantable: true },
  resolveFailure: { ...run, grantable: true },
  applyCiLabels: {
    ...runTarget((id, item) => [
      { kind: "run", id },
      ...Option.toArray(Option.map(item, (id): CallEffect => ({ kind: "item", id }))),
    ]),
    grantable: true,
  },
  rerunWorkflow: {
    permission: "operate",
    grantable: true,
    resolve: (input, targets) =>
      Effect.map(targets.repository(input.repository), (scope) => ({
        target: `${input.repository} workflow run ${input.workflowRunId} (${input.failedOnly ? "failed jobs" : "all jobs"})`,
        scope,
        input,
        effects: { workflow: input },
      })),
  },
  retryEffect: { ...run, grantable: true },
  pickOutcome: { ...run, grantable: true },
  editAndRetry: { ...run, grantable: false },
  retryWithCurrentAgent: { ...run, grantable: true },
  runAgain: {
    ...runTarget(() => []),
    grantable: false,
    created: (response) =>
      Effect.map(
        Schema.decodeEffect(Schema.fromJsonString(RunAgainResult))(response),
        (opened): CallEffect =>
          opened._tag === "Claimed"
            ? { kind: "run", id: opened.runId }
            : { kind: "ask", id: opened.ask.id },
      ),
  },
  intervene: { ...run, grantable: false },
  createIssue: {
    created: (response) =>
      Effect.map(
        Schema.decodeEffect(Schema.fromJsonString(CreatedIssue))(response),
        (issue): CallEffect => ({
          kind: "item",
          id: gitHubItemKey(issue.repository, issue.number),
        }),
      ),
    permission: "operate",
    grantable: false,
    resolve: (input, targets) =>
      Effect.map(targets.repository(input.repository), (scope) => ({
        target: input.repository,
        scope,
        input,
        effects: [],
      })),
  },
  moveProjectItem: { ...boardMove, grantable: true },
  moveBoardItem: { ...boardMove, grantable: true },
  // A merge changes the default branch; a member reads the diff before each one.
  mergePullRequest: { ...pullRequestMerge, grantable: false },
  pause: { ...loop, grantable: true },
  unpause: { ...loop, grantable: true },
  pauseProjectLoop: { ...loop, grantable: true },
  unpauseProjectLoop: { ...loop, grantable: true },
  resetCycleBudget: {
    permission: "operate",
    grantable: true,
    resolve: (askId, targets) =>
      Effect.map(targets.cycleBudgetAsk(askId), (scope) => ({
        target: `cycle budget ask ${askId}`,
        scope,
        input: askId,
        effects: [{ kind: "ask", id: askId }],
      })),
  },
  dismissNeed: { ...attention, grantable: false },
  undoDismissNeed: { ...attention, grantable: false },
  runWorkerPreflight: { ...worker, grantable: false },
  discardLeftovers: { ...worker, grantable: false },
  runPluginPreflight: { ...plugin, grantable: false },
  upgradeStatus: { ...instance, grantable: false },
  checkUpgrade: { ...instance, grantable: false },
  cancelUpgrade: { ...instance, grantable: false },
  requestUpgrade: { ...instance, grantable: false },
  workers: { ...instance, grantable: false },
  configurationRepositories: { ...instance, grantable: false },
  checkGitHubAccess: { ...instance, grantable: false },
  githubAccess: { ...instance, grantable: false },
};

/** Whether `name` is a write operation. */
export const isWriteOperation = (name: string): name is WriteOperation =>
  Object.hasOwn(writeDeclarations, name);

export const createdEffectDecoder = (operation: string) =>
  isWriteOperation(operation) ? writeDeclarations[operation].created : undefined;
