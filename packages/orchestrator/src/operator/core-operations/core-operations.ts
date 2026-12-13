import { WorkflowRerun } from "@usine/core/ci";
import { apiErrorMessage, catalogEntries, type CoreOperationName } from "@usine/api/messages";
import { EditAndRetry } from "@usine/api/run";
import { ColdTranscriptRequest } from "@usine/api/transcript";
import { AttemptId, AttemptTask } from "@usine/core/attempt";
import { CycleBudgetAskId } from "@usine/core/cycle-budget";
import { LoopName, OutcomeName } from "@usine/core/loop";
import { MessageCode, plainText, renderFromCatalog } from "@usine/core/message";
import { OperationName } from "@usine/core/plugin";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import {
  type OperationCall,
  type OperationDescriptor,
  type OperationOutcome,
  OperationRefusal,
} from "@usine/plugin/operation";
import { Effect, Layer, Match, Option, Schema } from "effect";
import {
  CORE_OPERATIONS,
  type CoreOperationHandler,
  PluginOperations,
} from "../../plugins/operations/operations.ts";
import { toApiError } from "../api-errors.ts";
import { confirms } from "./actions.ts";
import {
  writeDeclarations,
  type WriteOperation,
  type WriteRequest,
} from "../operations/declarations.ts";
import { Operator, type OperatorError } from "../operator.ts";

// The core's operations: the actions that the server picks for a person, as the button of a need
// or the action that unblocks a stalled item, and that a click runs because every parameter is an
// identifier that the server holds. Each one calls the Operator member of its typed endpoint, after
// the same right check, so a call through the operations route and one through the endpoint act
// alike.

/** What the server knows of one of the core's operations. */
interface CoreOperation {
  readonly descriptor: OperationDescriptor;
  /** The typed endpoint whose Operator member the operation calls, such as `retry`. */
  readonly endpoint: WriteOperation;
  /** The handler that calls `operator`. */
  readonly handler: (operator: Operator["Service"]) => CoreOperationHandler;
}

/**
 * The answer of the core's operation `operation` that ran, with its label, which the catalog
 * entry of its name builds from `labelData`.
 */
const completed = (
  operation: OperationName,
  labelData: Schema.JsonObject,
): Effect.Effect<OperationOutcome> =>
  renderFromCatalog(catalogEntries, operation, labelData).pipe(
    // The catalog's tests render every label from the data that its schema accepts.
    Effect.orDie,
    Effect.map(({ message }) => ({
      code: MessageCode.make("operation.completed"),
      data: { operation, label: plainText(message) },
    })),
  );

/**
 * Returns the operation `name`, which calls the Operator member of `endpoint` with the parameters
 * that `parameters` decodes: `request` names the target that the endpoint checks its permission
 * on, and `run` calls the member. A failure of the member is the refusal that the endpoint
 * answers, with its code and data.
 */
const coreOperation = <Parameters, Result>(spec: {
  readonly name: CoreOperationName;
  readonly endpoint: WriteOperation;
  readonly parameters: Schema.Codec<Parameters, Schema.JsonObject>;
  readonly request: (parameters: Parameters) => WriteRequest;
  /** The data of the operation's label in the outcome; none by default. */
  readonly labelData?: (parameters: Parameters) => Schema.JsonObject;
  readonly run: (
    operator: Operator["Service"],
    parameters: Parameters,
  ) => Effect.Effect<Result, OperatorError>;
  /**
   * The outcome of `result`, the success of the typed endpoint, or the refusal when the endpoint
   * succeeded without doing the action; `operation.completed` with the label by default.
   */
  readonly answer?: (
    result: Result,
    parameters: Parameters,
  ) => Effect.Effect<OperationOutcome, OperationRefusal>;
}): CoreOperation => {
  const name = OperationName.make(spec.name);
  const endpointId = `operator.${spec.endpoint}`;
  const isParameters = Schema.is(spec.parameters);
  /** The call's parameters, which `PluginOperations` decoded with this operation's schema. */
  const parametersOf = (call: OperationCall) =>
    isParameters(call.parameters)
      ? Effect.succeed(call.parameters)
      : Effect.die(`The parameters of ${name} weren't decoded with its schema`);
  /** The refusal that the typed endpoint answers for `error`. */
  const refusal = (error: OperatorError) => {
    const { code, data } = apiErrorMessage(toApiError(error, endpointId));
    return OperationRefusal.make({ code, data });
  };
  return {
    endpoint: spec.endpoint,
    descriptor: {
      name,
      label: MessageCode.make(name),
      parameters: spec.parameters,
      permission: writeDeclarations[spec.endpoint].permission,
      scope: "target",
      confirm: confirms(spec.name),
    },
    handler: (operator) => ({
      authorize: Option.some((call) =>
        parametersOf(call).pipe(
          Effect.flatMap((parameters) => operator.authorizeWrite(spec.request(parameters))),
          Effect.mapError((error) => (error._tag === "AccessDenied" ? error : refusal(error))),
          Effect.withSpan("CoreOperations.authorize", { attributes: { operation: name } }),
        ),
      ),
      run: (call) =>
        parametersOf(call).pipe(
          Effect.flatMap((parameters) =>
            spec.run(operator, parameters).pipe(
              Effect.mapError(refusal),
              Effect.tapError((refused) =>
                Effect.logInfo("A core operation refused its call as its typed endpoint does", {
                  operation: name,
                  endpoint: endpointId,
                  code: refused.code,
                }),
              ),
              Effect.flatMap((result) =>
                spec.answer === undefined
                  ? completed(name, spec.labelData?.(parameters) ?? {})
                  : spec.answer(result, parameters),
              ),
            ),
          ),
          Effect.withSpan("CoreOperations.run", { attributes: { operation: name } }),
        ),
    }),
  };
};

const RunParameters = Schema.Struct({ runId: RunId });
const AttemptParameters = Schema.Struct({ runId: RunId, attemptId: AttemptId });

/** The core's operations, which the orchestrator registers under `usine`. */
export const coreOperations: ReadonlyArray<CoreOperation> = [
  coreOperation({
    name: "usine.approve",
    endpoint: "approve",
    parameters: RunParameters,
    request: ({ runId }) => ({ operation: "approve", input: runId }),
    run: (operator, { runId }) => operator.approve(runId),
  }),
  coreOperation({
    name: "usine.retry",
    endpoint: "retry",
    parameters: RunParameters,
    request: ({ runId }) => ({ operation: "retry", input: runId }),
    run: (operator, { runId }) => operator.retry(runId),
  }),
  coreOperation({
    name: "usine.retry_with_current_agent",
    endpoint: "retryWithCurrentAgent",
    parameters: RunParameters,
    request: ({ runId }) => ({ operation: "retryWithCurrentAgent", input: runId }),
    run: (operator, { runId }) => operator.retryWithCurrentAgent(runId),
  }),
  coreOperation({
    name: "usine.resolve_failure",
    endpoint: "resolveFailure",
    parameters: AttemptParameters,
    request: ({ runId }) => ({ operation: "resolveFailure", input: runId }),
    // The outcome doesn't say whether the failure was a question.
    labelData: () => ({ question: false }),
    run: (operator, { runId, attemptId }) => operator.resolveFailure(runId, attemptId),
  }),
  coreOperation({
    name: "usine.retry_effect",
    endpoint: "retryEffect",
    labelData: () => ({ labels: false }),
    parameters: Schema.Struct({
      runId: RunId,
      applicationId: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
    request: ({ runId }) => ({ operation: "retryEffect", input: runId }),
    run: (operator, { runId, applicationId }) => operator.retryEffect(runId, applicationId),
  }),
  coreOperation({
    name: "usine.rerun_workflow",
    endpoint: "rerunWorkflow",
    parameters: WorkflowRerun,
    request: (input) => ({ operation: "rerunWorkflow", input }),
    labelData: ({ workflowRunId }) => ({ workflowRunId: String(workflowRunId) }),
    run: (operator, input) => operator.rerunWorkflow(input),
  }),
  coreOperation({
    name: "usine.apply_ci_labels",
    endpoint: "applyCiLabels",
    parameters: AttemptParameters,
    request: ({ runId }) => ({ operation: "applyCiLabels", input: runId }),
    run: (operator, { runId, attemptId }) => operator.applyCiLabels(runId, attemptId),
  }),
  coreOperation({
    name: "usine.pick_outcome",
    endpoint: "pickOutcome",
    parameters: Schema.Struct({ runId: RunId, attemptId: AttemptId, outcome: OutcomeName }),
    request: ({ runId }) => ({ operation: "pickOutcome", input: runId }),
    labelData: ({ outcome }) => ({ outcome }),
    run: (operator, { runId, attemptId, outcome }) =>
      operator.pickOutcome(runId, attemptId, outcome),
  }),
  coreOperation({
    name: "usine.run_again",
    endpoint: "runAgain",
    parameters: RunParameters,
    request: ({ runId }) => ({ operation: "runAgain", input: runId }),
    // The run's task and agent, unchanged, as a client that runs it again unchanged sends them.
    run: (operator, { runId }) =>
      operator
        .detail(runId, ColdTranscriptRequest.make())
        .pipe(
          Effect.flatMap(({ run }) =>
            operator.runAgain(
              runId,
              EditAndRetry.make({ task: AttemptTask.make(run.task), agent: run.agent }),
            ),
          ),
        ),
    // A used-up cycle budget opens no run: the endpoint answers the ask that it opened instead.
    answer: (result, { runId }) =>
      Match.valueTags(result, {
        Claimed: () => completed(OperationName.make("usine.run_again"), {}),
        CycleBlocked: ({ ask }) =>
          Effect.logInfo("Run again opened no run; the item's cycle budget is used up", {
            runId,
            askId: ask.id,
          }).pipe(
            Effect.andThen(
              Effect.fail(
                OperationRefusal.make({
                  code: MessageCode.make("run.cycle_blocked"),
                  data: { runId, askId: ask.id },
                }),
              ),
            ),
          ),
      }),
  }),
  coreOperation({
    name: "usine.reset_cycle_budget",
    endpoint: "resetCycleBudget",
    parameters: Schema.Struct({ askId: CycleBudgetAskId }),
    request: ({ askId }) => ({ operation: "resetCycleBudget", input: askId }),
    run: (operator, { askId }) => operator.resetCycleBudget(askId),
    answer: ({ replayedCiFixEventIds }) =>
      Effect.succeed({
        code: MessageCode.make("operation.cycle_budget_reset"),
        data: {
          replayedCiFixEventIds: [...replayedCiFixEventIds],
          replayedCiFixes: replayedCiFixEventIds.length,
        },
      }),
  }),
  coreOperation({
    name: "usine.unpause",
    endpoint: "unpause",
    parameters: Schema.Struct({ loop: LoopName }),
    request: ({ loop }) => ({ operation: "unpause", input: loop }),
    run: (operator, { loop }) => operator.unpause(loop),
  }),
  coreOperation({
    name: "usine.check_github_access",
    endpoint: "checkGitHubAccess",
    parameters: Schema.Struct({}),
    request: () => ({ operation: "checkGitHubAccess", input: undefined }),
    run: (operator) => operator.checkGitHubAccess,
  }),
  coreOperation({
    name: "usine.discard_leftovers",
    endpoint: "discardLeftovers",
    parameters: Schema.Struct({ worker: WorkerName }),
    request: ({ worker }) => ({ operation: "discardLeftovers", input: worker }),
    run: (operator, { worker }) => operator.discardLeftovers(worker),
  }),
];

/**
 * Returns the typed endpoint whose Operator member the core's operation `name` calls, such as
 * `retry` for `usine.retry`, or `None` for an operation that isn't the core's.
 */
export const coreOperationEndpoint = (name: OperationName): Option.Option<WriteOperation> =>
  Option.map(
    Option.fromUndefinedOr(coreOperations.find(({ descriptor }) => descriptor.name === name)),
    ({ endpoint }) => endpoint,
  );

/**
 * Registers the core's operations with `PluginOperations` under `usine`, each with the handler
 * that calls `Operator`.
 */
export const registerCoreOperations = Effect.gen(function* () {
  const operator = yield* Operator;
  const operations = yield* PluginOperations;
  yield* operations.register(
    CORE_OPERATIONS,
    coreOperations.map(({ descriptor }) => descriptor),
    new Map(coreOperations.map(({ descriptor, handler }) => [descriptor.name, handler(operator)])),
  );
}).pipe(Effect.withSpan("CoreOperations.register"));

/** Registers the core's operations when it builds; a table that the registry refuses is a defect. */
export const coreOperationsLayer: Layer.Layer<never, never, Operator | PluginOperations> =
  Layer.effectDiscard(registerCoreOperations.pipe(Effect.orDie));
