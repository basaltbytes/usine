import { type AccessScope, InstanceScope } from "@usine/core/access";
import type { CycleBudgetAskId } from "@usine/core/cycle-budget";
import type { LoopName } from "@usine/core/loop";
import type { RepositoryName } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import type { WorkerName } from "@usine/core/worker";
import type { AttentionKey } from "@usine/engine/attention";
import type { ItemNumber } from "@usine/core/item";
import { Effect, Option } from "effect";
import { type BoardLaneId, BoardMove, IssueDraft } from "../board.ts";
import type { PullRequestMerge } from "../merge/merge.ts";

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
  readonly pickOutcome: RunId;
  readonly editAndRetry: RunId;
  readonly retryWithCurrentAgent: RunId;
  readonly runAgain: RunId;
  readonly intervene: RunId;
  readonly moveProjectItem: BoardMove;
  readonly moveBoardItem: BoardMove;
  readonly createIssue: IssueDraft;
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
  readonly upgradeStatus: void;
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
  readonly boardLane: unknown;
}

/** Every lookup fails with `E`. */
export type SameTargetErrors<E> = { readonly [K in keyof TargetErrors]: E };

/** How the Operator finds the targets of write operations; `E` is what each lookup fails with. */
export interface WriteTargets<E extends TargetErrors> {
  /** The scope of the run's repository. */
  readonly run: (runId: RunId) => Effect.Effect<AccessScope, E["run"]>;
  readonly repository: (repository: RepositoryName) => Effect.Effect<AccessScope, E["repository"]>;
  /** The loop that `loop` names, project-qualified, and its scope. */
  readonly loop: (
    loop: LoopName,
  ) => Effect.Effect<{ readonly loop: LoopName; readonly scope: AccessScope }, E["loop"]>;
  /** The scope of the ask's repository. */
  readonly cycleBudgetAsk: (
    askId: CycleBudgetAskId,
  ) => Effect.Effect<AccessScope, E["cycleBudgetAsk"]>;
  readonly boardLane: (destination: {
    readonly repository: RepositoryName;
    readonly lane: BoardLaneId;
    readonly item: Option.Option<ItemNumber>;
  }) => Effect.Effect<BoardLaneId, E["boardLane"]>;
}

/** The lookup of `WriteTargets` that finds each write operation's target; `never` for none. */
export interface WriteLookups {
  readonly approve: "run";
  readonly retry: "run";
  readonly cancel: "run";
  readonly resolveFailure: "run";
  readonly applyCiLabels: "run";
  readonly pickOutcome: "run";
  readonly editAndRetry: "run";
  readonly retryWithCurrentAgent: "run";
  readonly runAgain: "run";
  readonly intervene: "run";
  readonly moveProjectItem: "repository" | "boardLane";
  readonly moveBoardItem: "repository" | "boardLane";
  readonly createIssue: "repository" | "boardLane";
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
  readonly upgradeStatus: never;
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
  /** Where the operation checks its permission. */
  readonly scope: AccessScope;
  /** The input as resolved, such as a short loop name qualified with its project. */
  readonly input: Input;
}

/** Whether a standing grant can cover the calls of an operation that needs more than `read`. */
export interface GrantStatement {
  /**
   * Whether a standing grant can cover a call of the operation in a project. `false` for an
   * operation that a member allows only once: one that sends free text to a coding agent that can
   * push, and a configuration write, which can rewrite a prompt that agents run. A call outside a
   * project is never grantable, whatever this states.
   */
  readonly grantable: boolean;
}

/**
 * The minimum permission of a write operation, how its input gives its target with the lookup
 * `Lookup` of `WriteTargets`, and whether a standing grant can cover its calls.
 */
interface WriteDeclaration<Input, Lookup extends keyof TargetErrors> extends GrantStatement {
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

const run: WriteResolver<RunId, "run"> = {
  permission: "operate",
  resolve: (runId, targets) =>
    Effect.map(targets.run(runId), (scope) => ({ target: `run ${runId}`, scope, input: runId })),
};

const boardMove: WriteResolver<BoardMove, "repository" | "boardLane"> = {
  permission: "operate",
  resolve: (move, targets) =>
    Effect.gen(function* () {
      const scope = yield* targets.repository(move.repository);
      const toLane = yield* targets.boardLane({
        repository: move.repository,
        lane: move.toLane,
        item: Option.some(move.item),
      });
      return {
        target: `${move.repository}#${move.item}`,
        scope,
        input: BoardMove.make({ ...move, toLane }),
      };
    }),
};

const issueCreation: WriteResolver<IssueDraft, "repository" | "boardLane"> = {
  permission: "operate",
  resolve: (draft, targets) =>
    Effect.gen(function* () {
      const scope = yield* targets.repository(draft.repository);
      const lane = yield* Option.match(draft.lane, {
        onNone: () => Effect.succeedNone,
        onSome: (requested) =>
          Effect.asSome(
            targets.boardLane({
              repository: draft.repository,
              lane: requested,
              item: Option.none(),
            }),
          ),
      });
      return {
        target: `a new issue in ${draft.repository}: ${draft.title}`,
        scope,
        input: IssueDraft.make({ ...draft, lane }),
      };
    }),
};

const pullRequestMerge: WriteResolver<PullRequestMerge, "repository"> = {
  permission: "maintain",
  resolve: (merge, targets) =>
    Effect.map(targets.repository(merge.repository), (scope) => ({
      target: `${merge.repository}#${merge.pullRequest} at ${merge.head.slice(0, 7)}`,
      scope,
      input: merge,
    })),
};

const loop: WriteResolver<LoopName, "loop"> = {
  permission: "operate",
  resolve: (requested, targets) =>
    Effect.map(targets.loop(requested), ({ loop: resolved, scope }) => ({
      target: `loop ${resolved}`,
      scope,
      input: resolved,
    })),
};

const attention: WriteResolver<AttentionKey, never> = {
  permission: "admin",
  resolve: (key) => Effect.succeed({ ...instanceTarget(`attention item ${key.id}`), input: key }),
};

const worker: WriteResolver<WorkerName, never> = {
  permission: "admin",
  resolve: (name) => Effect.succeed({ ...instanceTarget(`worker ${name}`), input: name }),
};

const instance: WriteResolver<void, never> = {
  permission: "admin",
  resolve: (input) => Effect.succeed({ ...instanceTarget("the instance"), input }),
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
  applyCiLabels: { ...run, grantable: true },
  pickOutcome: { ...run, grantable: true },
  editAndRetry: { ...run, grantable: false },
  retryWithCurrentAgent: { ...run, grantable: true },
  runAgain: { ...run, grantable: false },
  intervene: { ...run, grantable: false },
  moveProjectItem: { ...boardMove, grantable: true },
  moveBoardItem: { ...boardMove, grantable: true },
  createIssue: { ...issueCreation, grantable: false },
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
      })),
  },
  dismissNeed: { ...attention, grantable: false },
  undoDismissNeed: { ...attention, grantable: false },
  runWorkerPreflight: { ...worker, grantable: false },
  discardLeftovers: { ...worker, grantable: false },
  upgradeStatus: { ...instance, grantable: false },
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
