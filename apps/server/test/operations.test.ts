import { brainView } from "@usine/api/brain";
import { AppPermissionError } from "@usine/github/github-app";
import { EffectRefusedError } from "@usine/core/effect";
import { EffectNotRetryable } from "@usine/engine/effects";
import { assert, describe, it } from "@effect/vitest";
import { OperationId } from "@usine/api/auth";
import { GitHubAccessView } from "@usine/api/github";
import { CycleBudgetResetView } from "@usine/api/needs";
import {
  type AccessDenied,
  administratorPermissions,
  GitHubUserId,
  InstanceScope,
  type PermissionGrant,
  type ProjectRole,
  ProjectScope,
  RequestPermissions,
  requirePermission,
  RoleBinding,
} from "@usine/core/access";
import { AgentName } from "@usine/core/agent";
import { AttemptId } from "@usine/core/attempt";
import {
  CycleBudgetAsk,
  CycleBudgetAskId,
  CycleCount,
  CycleLimit,
  LoopCycleCount,
} from "@usine/core/cycle-budget";
import { LoopName, OutcomeName } from "@usine/core/loop";
import { OperatorLogin } from "@usine/core/operator";
import { OperationName } from "@usine/core/plugin";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { LoopRuntimeState } from "@usine/engine/loop-control";
import { CycleBudgetResetRejectedError } from "@usine/engine/cycle-budget";
import {
  Claimed,
  CycleBlocked,
  LeftoversDiscardRejectedError,
  RunOperationRejectedError,
  RunRetryBlockedError,
} from "@usine/engine/engine";
import { EventId } from "@usine/core/event";
import { BackendUnavailableError, LoopNotFoundError, Operator } from "@usine/orchestrator/operator";
import { registerCoreOperations } from "@usine/orchestrator/operator/core-operations";
import { operatorPermissions } from "@usine/api/permissions";
import { PluginOperations } from "@usine/orchestrator/plugins/operations";
import type { OperationCall } from "@usine/plugin/operation";
import { Deferred, Effect, Fiber, Layer, Option, Ref, Schema, type Scope } from "effect";
import { HttpRouter } from "effect/http";
import {
  repository,
  supervisedRuntime,
} from "../../../packages/orchestrator/test/plugins/support.ts";
import { RunDetailView, RunView } from "@usine/api/run";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { rawItemRef, ItemKey } from "@usine/core/item";
import { runCan, stateView } from "./support/can.ts";
import { alice, authFixture, localSecret } from "./auth/fixture.ts";
import { authenticatedRoutes } from "../src/auth/http.ts";
import {
  RequestCredentialKind,
  RequestMember,
  RequestOperations,
  RequestPluginOperations,
} from "../src/auth/request.ts";
import { apiRoutes } from "../src/http.ts";
import { apiCatalogs } from "./streams.ts";
import {
  project,
  recheck,
  refuse,
  runToolPlugin,
  toolInstance,
  toolPlugin,
} from "./support/tool-plugin.ts";

const runId = RunId.make("run-1");
const attemptId = AttemptId.make("attempt-1");
const loop = LoopName.make("review-issue");
const askId = CycleBudgetAskId.make("ask-1");
const worker = WorkerName.make("local");
const agent = AgentName.make("developer");

/** The grants of a member with `role` on the project `demo`. */
const grantsOf = (role: ProjectRole) =>
  RoleBinding.make({
    name: role,
    member: GitHubUserId.make(1),
    role,
    scope: ProjectScope.make({ project }),
  }).permissions;

const operateOnProject = grantsOf("operator");
const readOnProject = grantsOf("viewer");

/** A Run whose detail gives the task and Agent that running it again unchanged sends. */
const detail = RunDetailView.make({
  agentDefinitionChanged: false,
  sessionState: [],
  run: RunView.make({
    item: rawItemRef(ItemKey.make("issue:31")),
    agentBrain: brainView(
      BrainSpec.make({
        harness: Harness.make("codex"),
        model: ModelId.make("test-model"),
        options: { effort: Effort.make("high") },
      }),
    ),
    id: runId,
    itemKey: ItemKey.make("issue:31"),
    loop,
    repository,
    agent,
    state: stateView("Succeeded"),
    loopPaused: false,
    openedAt: "2026-09-01T12:00:00.000Z",
    closedAt: "2026-09-01T12:30:00.000Z",
    task: "Review issue 31.",
    attempts: [],
    approval: null,
    runAgain: null,
    resultMessage: null,
    pullRequestUrl: null,
    can: runCan([]),
  }),
  eventDedupKey: "issue:31",
  eventPayload: {},
  transcript: [],
  earlierTranscript: [],
});

/** The ask that a run again opens on an item whose cycle budget is used up. */
const blockingAsk = CycleBudgetAsk.make({
  id: askId,
  itemKey: detail.run.itemKey,
  repository,
  loop,
  limit: CycleLimit.make(1),
  counts: [
    LoopCycleCount.make({ loop, admitted: CycleCount.make(1), completed: CycleCount.make(1) }),
  ],
});

/**
 * The state of the fake Operator: the actions it took, whether it refuses each one as the engine
 * refuses an action in the wrong state, and the gate that holds `retry` until it opens.
 */
interface OperatorState {
  readonly actions: Array<string>;
  refusing: boolean;
  gate: Option.Option<Deferred.Deferred<void>>;
  /** Whether `runAgain` finds the item's cycle budget used up and opens an ask, not a run. */
  cycleBlocked: boolean;
  /** The blocked CI fix events that `resetCycleBudget` replays. */
  replayed: ReadonlyArray<EventId>;
}

/**
 * An Operator that checks the request's permission on the project `demo`, or on the instance for an
 * operation that needs admin, as `authorizeWrite` does, and then records each action, or refuses
 * it while `state.refusing`.
 */
const fakeOperator = (state: OperatorState) => {
  const authorize = (operation: keyof typeof operatorPermissions) => {
    const permission = operatorPermissions[operation];
    if (permission === "public") return Effect.void;
    return requirePermission(
      permission,
      permission === "admin" ? InstanceScope.make() : ProjectScope.make({ project }),
    );
  };
  const act = <A, E>(
    operation: keyof typeof operatorPermissions,
    action: string,
    refusal: E,
    answer: A,
  ): Effect.Effect<A, E | AccessDenied> =>
    authorize(operation).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          state.refusing
            ? Effect.fail(refusal)
            : Effect.sync(() => {
                state.actions.push(action);
                return answer;
              }),
        ),
      ),
    );
  const rejected = (operation: RunOperationRejectedError["operation"]) =>
    RunOperationRejectedError.make({ runId, operation, state: "Running" });
  const blocked = RunRetryBlockedError.make({
    runId,
    openRunId: RunId.make("run-2"),
    openLoop: loop,
    message: "Run run-2 of the same loop and item is open.",
  });
  return Layer.mock(Operator)({
    authorizeWrite: (request) => authorize(request.operation),
    detail: () => Effect.succeed(detail),
    approve: (id) => act("approve", `approve:${id}`, rejected("approve"), undefined),
    retry: (id) =>
      act("retry", `retry:${id}`, blocked, undefined).pipe(
        Effect.tap(() =>
          Option.match(state.gate, { onNone: () => Effect.void, onSome: Deferred.await }),
        ),
      ),
    retryWithCurrentAgent: (id) =>
      act("retryWithCurrentAgent", `retry-current-agent:${id}`, blocked, undefined),
    resolveFailure: (id, attempt) =>
      act("resolveFailure", `resolve:${id}:${attempt}`, rejected("resolveFailure"), undefined),
    retryEffect: (id, applicationId) =>
      act(
        "retryEffect",
        `retry-effect:${id}:${applicationId}`,
        applicationId === 18
          ? EffectRefusedError.make({ message: "Webhook returned 503" })
          : EffectNotRetryable.make({ applicationId, state: "applied" }),
        undefined,
      ),
    rerunWorkflow: (request) =>
      act(
        "rerunWorkflow",
        `rerun:${request.repository}:${request.workflowRunId}:${request.failedOnly}`,
        AppPermissionError.make({ missing: ["actions: write"], message: "Grant actions: write." }),
        undefined,
      ),
    applyCiLabels: (id, attempt) =>
      act("applyCiLabels", `ci-labels:${id}:${attempt}`, rejected("applyCiLabels"), undefined),
    pickOutcome: (id, attempt, outcome) =>
      act("pickOutcome", `pick:${id}:${attempt}:${outcome}`, rejected("pickOutcome"), undefined),
    runAgain: (id, edit) =>
      act(
        "runAgain",
        `run-again:${id}:${edit.task}:${edit.agent}`,
        rejected("runAgain"),
        state.cycleBlocked
          ? CycleBlocked.make({ eventId: EventId.make("event-2"), ask: blockingAsk })
          : Claimed.make({ eventId: EventId.make("event-2"), runId: RunId.make("run-2") }),
      ),
    resetCycleBudget: (id) =>
      act(
        "resetCycleBudget",
        `reset:${id}`,
        CycleBudgetResetRejectedError.make({ askId: id }),
        CycleBudgetResetView.make({ replayedCiFixEventIds: state.replayed }),
      ),
    unpause: (name) =>
      act(
        "unpause",
        `unpause:${name}`,
        LoopNotFoundError.make({ loop: name, message: `No loop is named ${name}.` }),
        LoopRuntimeState.make({ loop: name, paused: false }),
      ),
    checkGitHubAccess: act(
      "checkGitHubAccess",
      "check-github-access",
      BackendUnavailableError.make({
        feature: "github_access_check",
        message: "usine acts on GitHub without an App.",
      }),
      GitHubAccessView.make({ checkedAt: "2026-12-07T16:00:00.000Z", problems: [] }),
    ),
    discardLeftovers: (name) =>
      act(
        "discardLeftovers",
        `discard:${name}`,
        LeftoversDiscardRejectedError.make({ worker: name, running: 2 }),
        undefined,
      ),
  });
};

/** The body of an answer: a message, or an API error. */
const AnswerBody = Schema.Struct({
  code: Schema.optional(Schema.String),
  data: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  message: Schema.optional(Schema.String),
});

/** What a request answered: its status, its body, and its text, for assertion messages. */
interface Answer {
  readonly status: number;
  readonly body: typeof AnswerBody.Type;
  readonly text: string;
}

/** What a request carries besides its route and body. */
interface Credential {
  readonly grants?: ReadonlyArray<PermissionGrant>;
  readonly turn?: boolean;
  readonly ceiling?: Option.Option<ReadonlyArray<OperationId>>;
  /** The device token's plugin operations; `None`, the default, stands for a session. */
  readonly pluginOperations?: Option.Option<ReadonlyArray<OperationName>>;
}

/**
 * Runs `body` with the routes of a server whose Operator is the fake one over `state`, whose
 * `PluginOperations` holds the core's operations and the tool plugin's, and whose plugin runs
 * when `running`. `post` sends a request as the member alice with the session's credential.
 */
const withServer = <A, E>(
  options: { readonly running: boolean },
  body: (
    post: (
      path: string,
      payload: Schema.JsonObject,
      credential?: Credential,
    ) => Effect.Effect<Answer>,
    state: OperatorState,
    calls: Ref.Ref<ReadonlyArray<OperationCall>>,
    /** Sends a request through the real auth guard with the bearer `secret`. */
    postGuarded: (
      path: string,
      payload: Schema.JsonObject,
      secret: string,
    ) => Effect.Effect<Answer, never, Scope.Scope>,
  ) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const state: OperatorState = {
      actions: [],
      refusing: false,
      gate: Option.none(),
      cycleBlocked: false,
      replayed: [],
    };
    const operator = fakeOperator(state);
    const calls = yield* Ref.make<ReadonlyArray<OperationCall>>([]);
    const loaded = yield* toolInstance;
    const { layer } = supervisedRuntime([toolPlugin(calls)], loaded);
    return yield* Effect.gen(function* () {
      if (options.running) yield* runToolPlugin;
      yield* registerCoreOperations.pipe(Effect.provide(operator));
      const operations = yield* PluginOperations;
      const routes = apiRoutes.pipe(Layer.provide(apiCatalogs));
      const handlerFor = (credential: Credential) =>
        HttpRouter.toWebHandler(
          routes.pipe(
            HttpRouter.provideRequest(
              Layer.mergeAll(
                operator,
                Layer.succeed(PluginOperations, operations),
                Layer.succeed(RequestPermissions, credential.grants ?? operateOnProject),
                Layer.succeed(
                  RequestCredentialKind,
                  Option.some(credential.turn === true ? ("turn" as const) : ("member" as const)),
                ),
                Layer.succeed(RequestOperations, credential.ceiling ?? Option.none()),
                Layer.succeed(
                  RequestPluginOperations,
                  credential.pluginOperations ?? Option.none(),
                ),
                Layer.succeed(RequestMember, Option.some(alice)),
              ),
            ),
          ),
          { disableLogger: true },
        );
      const send = (
        path: string,
        payload: Schema.JsonObject,
        web: () => {
          readonly handler: (request: Request) => Promise<Response>;
          readonly dispose: () => Promise<void>;
        },
        headers: Record<string, string> = {},
      ) =>
        Effect.gen(function* () {
          const sent = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.JsonObject))(
            payload,
          ).pipe(Effect.orDie);
          return yield* Effect.acquireUseRelease(
            Effect.sync(web),
            ({ handler }) =>
              Effect.gen(function* () {
                const request = new Request(`http://localhost${path}`, {
                  method: "POST",
                  headers: { "content-type": "application/json", ...headers },
                  body: sent,
                });
                const response = yield* Effect.promise(() => handler(request));
                const text = yield* Effect.promise(() => response.text());
                const answered = yield* Schema.decodeEffect(Schema.fromJsonString(AnswerBody))(
                  text,
                ).pipe(Effect.orDie);
                return { status: response.status, body: answered, text } satisfies Answer;
              }),
            ({ dispose }) => Effect.promise(() => dispose()),
          );
        });
      const post = (path: string, payload: Schema.JsonObject, credential: Credential = {}) =>
        send(path, payload, () => handlerFor(credential));
      const postGuarded = (path: string, payload: Schema.JsonObject, secret: string) =>
        Effect.gen(function* () {
          const services = yield* Effect.orDie(authFixture());
          const { guard } = authenticatedRoutes(services);
          const guarded = () =>
            HttpRouter.toWebHandler(
              routes.pipe(
                Layer.provide(guard.layer),
                HttpRouter.provideRequest(
                  Layer.merge(operator, Layer.succeed(PluginOperations, operations)),
                ),
              ),
              { disableLogger: true },
            );
          return yield* send(path, payload, guarded, { authorization: `Bearer ${secret}` });
        });
      return yield* body(post, state, calls, postGuarded);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped);

/** The body of a call of `operation` through the operations route. */
const operationCall = (parameters: Record<string, string | number | boolean>) => ({
  parameters,
  repository: null,
});

/** Each of the core's operations: its name, its parameters, and the typed endpoint that does it. */
const rows: ReadonlyArray<{
  readonly operation: string;
  /** The operation's label, which its outcome names. */
  readonly label: string;
  readonly parameters: Record<string, string | number | boolean>;
  readonly path: string;
  readonly payload: Schema.JsonObject;
  /** The outcome, when it isn't `operation.completed` with the label. */
  readonly outcome?: typeof AnswerBody.Type;
}> = [
  {
    operation: "usine.approve",
    label: "Approve",
    parameters: { runId },
    path: `/api/runs/${runId}/approve`,
    payload: {},
  },
  {
    operation: "usine.retry",
    label: "Retry",
    parameters: { runId },
    path: `/api/runs/${runId}/retry`,
    payload: {},
  },
  {
    operation: "usine.retry_with_current_agent",
    label: "Retry with current agent",
    parameters: { runId },
    path: `/api/runs/${runId}/retry-with-current-agent`,
    payload: {},
  },
  {
    operation: "usine.resolve_failure",
    label: "Mark resolved",
    parameters: { runId, attemptId },
    path: `/api/runs/${runId}/resolve-failure`,
    payload: { attemptId },
  },
  {
    operation: "usine.retry_effect",
    label: "Send again",
    parameters: { runId, applicationId: 17 },
    path: `/api/runs/${runId}/effects/17/retry`,
    payload: {},
  },
  {
    operation: "usine.rerun_workflow",
    label: "Rerun 42",
    parameters: { repository, workflowRunId: 42, failedOnly: false },
    path: "/api/github/actions/rerun",
    payload: { repository, workflowRunId: 42, failedOnly: false },
  },
  {
    operation: "usine.apply_ci_labels",
    label: "Apply CI labels",
    parameters: { runId, attemptId },
    path: `/api/runs/${runId}/apply-ci-labels`,
    payload: { attemptId },
  },
  {
    operation: "usine.pick_outcome",
    label: "Pick approved",
    parameters: { runId, attemptId, outcome: OutcomeName.make("approved") },
    path: `/api/runs/${runId}/pick-outcome`,
    payload: { attemptId, outcome: "approved" },
  },
  {
    operation: "usine.run_again",
    label: "Run again",
    parameters: { runId },
    path: `/api/runs/${runId}/run-again`,
    payload: { task: detail.run.task, agent },
  },
  {
    operation: "usine.reset_cycle_budget",
    label: "Reset cycle budget",
    parameters: { askId },
    path: "/api/cycle-budgets/reset",
    payload: { askId },
    outcome: {
      code: "operation.cycle_budget_reset",
      data: { replayedCiFixEventIds: [], replayedCiFixes: 0 },
      message: "Done: Reset cycle budget.",
    },
  },
  {
    operation: "usine.unpause",
    label: "Resume",
    parameters: { loop },
    path: `/api/loops/${loop}/unpause`,
    payload: {},
  },
  {
    operation: "usine.check_github_access",
    label: "Check GitHub access again",
    parameters: {},
    path: "/api/github/access/check",
    payload: {},
  },
  {
    operation: "usine.discard_leftovers",
    label: "Discard leftovers",
    parameters: { worker },
    path: `/api/workers/${worker}/discard-leftovers`,
    payload: {},
  },
];

const admin = { grants: administratorPermissions };

/** The credential for `operation`: an instance admin for the operations that need admin. */
const credentialFor = (operation: string): Credential =>
  ["usine.check_github_access", "usine.discard_leftovers"].includes(operation) ? admin : {};

describe("the operations route", () => {
  for (const row of rows) {
    it.live(`does what the typed endpoint does for ${row.operation}, and refuses alike`, () =>
      withServer({ running: false }, (post, state) =>
        Effect.gen(function* () {
          const credential = credentialFor(row.operation);
          const route = `/api/operations/${row.operation}`;
          const typed = yield* post(row.path, row.payload, credential);
          assert.strictEqual(typed.status, 200, typed.text);
          const typedActions = state.actions.splice(0);
          const called = yield* post(route, operationCall(row.parameters), credential);
          assert.strictEqual(called.status, 200, called.text);
          assert.deepStrictEqual(
            called.body,
            row.outcome ?? {
              code: "operation.completed",
              data: { operation: row.operation, label: row.label },
              message: `Done: ${row.label}.`,
            },
          );
          assert.deepStrictEqual(state.actions.splice(0), typedActions);
          assert.strictEqual(typedActions.length, 1);

          state.refusing = true;
          const typedRefusal = yield* post(row.path, row.payload, credential);
          const refusal = yield* post(route, operationCall(row.parameters), credential);
          assert.notStrictEqual(typedRefusal.status, 200);
          assert.strictEqual(refusal.status, 409, refusal.text);
          assert.strictEqual(refusal.body.code, typedRefusal.body.code);
          assert.deepStrictEqual(refusal.body.data, typedRefusal.body.data);
          assert.deepStrictEqual(state.actions, []);
        }),
      ),
    );
  }

  it.live("reports a refused resend on both routes with the delivery reason", () =>
    withServer({ running: false }, (post, state) =>
      Effect.gen(function* () {
        state.refusing = true;
        const credential = credentialFor("usine.retry_effect");
        const typed = yield* post(`/api/runs/${runId}/effects/18/retry`, {}, credential);
        const operation = yield* post(
          "/api/operations/usine.retry_effect",
          operationCall({ runId, applicationId: 18 }),
          credential,
        );
        for (const response of [typed, operation]) {
          assert.strictEqual(response.status, 409, response.text);
          assert.strictEqual(response.body.code, "effect.delivery_failed");
          assert.deepStrictEqual(response.body.data, { detail: "Webhook returned 503" });
        }
      }),
    ),
  );

  it.live("refuses a run again that opened no run because the item's cycle budget is used up", () =>
    withServer({ running: false }, (post, state) =>
      Effect.gen(function* () {
        state.cycleBlocked = true;
        const typed = yield* post(`/api/runs/${runId}/run-again`, {
          task: detail.run.task,
          agent,
        });
        assert.strictEqual(typed.status, 200, typed.text);
        assert.include(typed.text, `"_tag":"CycleBlocked"`);
        const called = yield* post("/api/operations/usine.run_again", operationCall({ runId }));
        assert.strictEqual(called.status, 409, called.text);
        assert.deepStrictEqual(called.body, {
          code: "run.cycle_blocked",
          data: { runId, askId },
          message:
            "No run opened: the item's cycle budget is used up. Reset it in Needs attention, then run it again.",
        });
      }),
    ),
  );

  it.live("counts the CI fixes that a cycle budget reset replayed in its outcome", () =>
    withServer({ running: false }, (post, state) =>
      Effect.gen(function* () {
        state.replayed = [EventId.make("blocked-ci-fix")];
        const called = yield* post(
          "/api/operations/usine.reset_cycle_budget",
          operationCall({ askId }),
        );
        assert.strictEqual(called.status, 200, called.text);
        assert.deepStrictEqual(called.body, {
          code: "operation.cycle_budget_reset",
          data: { replayedCiFixEventIds: ["blocked-ci-fix"], replayedCiFixes: 1 },
          message: "Done: Reset cycle budget. Replayed 1 CI fix.",
        });
      }),
    ),
  );

  it.live("refuses a member without the operation's permission, and runs nothing", () =>
    withServer({ running: false }, (post, state) =>
      Effect.gen(function* () {
        for (const row of rows) {
          const credential = { grants: readOnProject };
          const typed = yield* post(row.path, row.payload, credential);
          const called = yield* post(
            `/api/operations/${row.operation}`,
            operationCall(row.parameters),
            credential,
          );
          assert.strictEqual(typed.status, 403, row.operation);
          assert.strictEqual(called.status, 403, row.operation);
          assert.strictEqual(called.body.code, "access.denied", row.operation);
          assert.strictEqual(called.body.data?.reason, "permission", row.operation);
          assert.strictEqual(called.body.data?.operation, row.operation);
        }
        assert.deepStrictEqual(state.actions, []);
      }),
    ),
  );

  it.live("refuses a supervisor turn, even with an admin's grants", () =>
    withServer({ running: true }, (post, state, calls) =>
      Effect.gen(function* () {
        const called = yield* post("/api/operations/usine.retry", operationCall({ runId }), {
          ...admin,
          turn: true,
        });
        assert.strictEqual(called.status, 403);
        assert.strictEqual(called.body.code, "access.denied");
        assert.strictEqual(called.body.data?.reason, "supervisor_turn");
        const plugin = yield* post(
          `/api/operations/${recheck}`,
          { parameters: {}, repository },
          { ...admin, turn: true },
        );
        assert.strictEqual(plugin.body.data?.reason, "supervisor_turn");
        assert.deepStrictEqual(state.actions, []);
        const pluginCalls = yield* Ref.get(calls);
        assert.deepStrictEqual(pluginCalls, []);
      }),
    ),
  );

  it.live("admits a token whose ceiling lists the typed endpoint, and refuses one without", () =>
    withServer({ running: true }, (post, state, calls) =>
      Effect.gen(function* () {
        const route = OperationId.make("operations.callOperation");
        const retry = OperationId.make("operator.retry");
        const listed = yield* post("/api/operations/usine.retry", operationCall({ runId }), {
          ceiling: Option.some([route, retry]),
        });
        assert.strictEqual(listed.status, 200, listed.text);
        assert.deepStrictEqual(state.actions.splice(0), [`retry:${runId}`]);

        const unlisted = yield* post("/api/operations/usine.retry", operationCall({ runId }), {
          ceiling: Option.some([route, OperationId.make("operator.approve")]),
        });
        assert.strictEqual(unlisted.status, 403);
        assert.strictEqual(unlisted.body.data?.reason, "token_ceiling");
        assert.strictEqual(unlisted.body.data?.operation, "operator.retry");

        const withoutRoute = yield* post("/api/operations/usine.retry", operationCall({ runId }), {
          ceiling: Option.some([retry]),
        });
        assert.strictEqual(withoutRoute.status, 403);
        assert.strictEqual(withoutRoute.body.data?.reason, "token_ceiling");
        assert.deepStrictEqual(state.actions, []);

        // A plugin's operation needs its name in the token's list of plugin operations.
        const pluginCall = { parameters: {}, repository };
        const unlistedPlugin = yield* post(`/api/operations/${recheck}`, pluginCall, {
          ceiling: Option.some([route]),
          pluginOperations: Option.some([]),
        });
        assert.strictEqual(unlistedPlugin.body.data?.reason, "token_ceiling");
        const pluginCalls = yield* Ref.get(calls);
        assert.deepStrictEqual(pluginCalls, []);
        const listedPlugin = yield* post(`/api/operations/${recheck}`, pluginCall, {
          ceiling: Option.some([route]),
          pluginOperations: Option.some([recheck]),
        });
        assert.strictEqual(listedPlugin.status, 200, listedPlugin.text);
      }),
    ),
  );

  it.live("refuses the local admin secret with member_required before any handler runs", () =>
    withServer({ running: true }, (_post, state, calls, postGuarded) =>
      Effect.gen(function* () {
        const core = yield* postGuarded(
          "/api/operations/usine.retry",
          operationCall({ runId }),
          localSecret,
        );
        assert.strictEqual(core.status, 403, core.text);
        assert.strictEqual(core.body.code, "access.denied");
        assert.strictEqual(core.body.data?.reason, "member_required");
        const plugin = yield* postGuarded(
          `/api/operations/${recheck}`,
          { parameters: {}, repository },
          localSecret,
        );
        assert.strictEqual(plugin.status, 403, plugin.text);
        assert.strictEqual(plugin.body.data?.reason, "member_required");
        assert.deepStrictEqual(state.actions, []);
        const pluginCalls = yield* Ref.get(calls);
        assert.deepStrictEqual(pluginCalls, []);
      }),
    ),
  );

  it.live(
    "refuses a plugin's operation to a device token without a ceiling that doesn't list it",
    () =>
      withServer({ running: true }, (post, state, calls) =>
        Effect.gen(function* () {
          const pluginCall = { parameters: {}, repository };
          const unlisted = yield* post(`/api/operations/${recheck}`, pluginCall, {
            pluginOperations: Option.some([]),
          });
          assert.strictEqual(unlisted.status, 403, unlisted.text);
          assert.strictEqual(unlisted.body.code, "access.denied");
          assert.strictEqual(unlisted.body.data?.reason, "token_ceiling");
          assert.strictEqual(unlisted.body.data?.operation, recheck);
          const unlistedCalls = yield* Ref.get(calls);
          assert.deepStrictEqual(unlistedCalls, []);

          const listed = yield* post(`/api/operations/${recheck}`, pluginCall, {
            pluginOperations: Option.some([recheck]),
          });
          assert.strictEqual(listed.status, 200, listed.text);

          // Without a ceiling, the token still stands for its member for the core's operations.
          const core = yield* post("/api/operations/usine.retry", operationCall({ runId }), {
            pluginOperations: Option.some([]),
          });
          assert.strictEqual(core.status, 200, core.text);
          assert.deepStrictEqual(state.actions, [`retry:${runId}`]);
        }),
      ),
  );

  it.live("runs one of two concurrent calls with the same parameters, and refuses the other", () =>
    withServer({ running: false }, (post, state) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        state.gate = Option.some(gate);
        const first = yield* Effect.forkChild(
          post("/api/operations/usine.retry", operationCall({ runId })),
        );
        yield* Effect.sync(() => state.actions.length).pipe(
          Effect.repeat({ until: (length) => length === 1 }),
        );
        const second = yield* post("/api/operations/usine.retry", operationCall({ runId }));
        assert.strictEqual(second.status, 409);
        assert.strictEqual(second.body.code, "operation.in_progress");
        yield* Deferred.succeed(gate, undefined);
        const answered = yield* Fiber.join(first);
        assert.strictEqual(answered.status, 200);
        assert.deepStrictEqual(state.actions, [`retry:${runId}`]);
      }),
    ),
  );

  it.live("calls a plugin's operation, and passes its refusal on with its own code", () =>
    withServer({ running: true }, (post, _state, calls) =>
      Effect.gen(function* () {
        const answered = yield* post(`/api/operations/${recheck}`, {
          parameters: {},
          repository,
        });
        assert.strictEqual(answered.status, 200, answered.text);
        assert.deepStrictEqual(answered.body, {
          code: "tool.rechecked",
          data: { repository },
          message: "Checked acme/demo again.",
        });
        const recorded = yield* Ref.get(calls);
        assert.deepStrictEqual(
          recorded.map(({ caller }) => caller.login),
          [OperatorLogin.make("alice")],
        );
        const refused = yield* post(`/api/operations/${refuse}`, { parameters: {}, repository });
        assert.strictEqual(refused.status, 409);
        assert.deepStrictEqual(refused.body, {
          code: "tool.refused",
          data: { state: "busy" },
          message: "The tool is busy.",
        });
        const unknown = yield* post("/api/operations/tool.missing", {
          parameters: {},
          repository,
        });
        assert.strictEqual(unknown.status, 404);
        assert.strictEqual(unknown.body.code, "operation.unknown");
        const invalid = yield* post(`/api/operations/${recheck}`, {
          parameters: {},
          repository: null,
        });
        assert.strictEqual(invalid.status, 400);
        assert.strictEqual(invalid.body.code, "operation.parameters_invalid");
      }),
    ),
  );

  it.live("answers plugin.not_running for a plugin that doesn't run", () =>
    withServer({ running: false }, (post, _state, calls) =>
      Effect.gen(function* () {
        const answered = yield* post(`/api/operations/${recheck}`, {
          parameters: {},
          repository,
        });
        assert.strictEqual(answered.status, 503);
        assert.strictEqual(answered.body.code, "plugin.not_running");
        assert.deepStrictEqual(answered.body.data, { operation: recheck, plugin: "tool" });
        const pluginCalls = yield* Ref.get(calls);
        assert.deepStrictEqual(pluginCalls, []);
      }),
    ),
  );
});
