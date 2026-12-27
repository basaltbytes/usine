import {
  type MutationKey,
  type MutationState,
  type QueryClient,
  useMutation,
  useMutationState,
  useQueryClient,
} from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { type AttemptId, AttemptTask } from "@usine/core/attempt";
import type { OutcomeName } from "@usine/core/loop";
import { canonicalRepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { Option, Schema } from "effect";
import { ColdTranscriptRequest } from "@usine/api/transcript";
import { EditAndRetry, type RunView } from "@usine/api/run";
import { AttentionView } from "@usine/api/overview";
import { isApiError } from "@usine/api/errors";
import { attentionQuery, overviewQuery } from "~/lib/overview";
import { deskQuery } from "~/lib/desk/queries";
import { readRunDetail, runDetailKey } from "~/lib/runs/queries";
import { api, viewsApi } from "~/lib/api";

/**
 * An operator action on one Run; resolving a failure, applying the CI labels of a CI wait that
 * didn't finish, and picking the outcome of a report without one include the failed Attempt.
 */
export type RunActionRequest =
  | { readonly action: "approve" | "retry" | "retryWithCurrentAgent" | "cancel" }
  | { readonly action: "resolveFailure" | "applyCiLabels"; readonly attemptId: AttemptId }
  | {
      readonly action: "pickOutcome";
      readonly attemptId: AttemptId;
      readonly outcome: OutcomeName;
    };

interface RunActionVariables {
  readonly runId: RunId;
  readonly request: RunActionRequest;
}

// The mutation key of all Run actions, so any screen can see one in flight.
const runActionKey = ["run-action"] as const;

/** The mutation key of all operation calls, so any screen can see one on a Run in flight. */
export const operationCallKey = ["operation-call"] as const;

const decodeRunParameters = Schema.decodeUnknownOption(Schema.Struct({ runId: RunId }));

/** Returns the Run that an operation's `parameters` name in `runId`, as the core's operations do. */
export const operationRun = (parameters: Schema.JsonObject): RunId | undefined =>
  Option.getOrUndefined(Option.map(decodeRunParameters(parameters), ({ runId }) => runId));

const withoutRunNeeds = (attention: AttentionView, runId: RunId): AttentionView =>
  AttentionView.make({
    ...attention,
    needsYou: attention.needsYou.filter((need) => !("runId" in need) || need.runId !== runId),
  });

/**
 * Removes the Run's Needs you entries from the cached attention after an action on it succeeded:
 * the attention refetch can take seconds, and until then Needs you would still offer the action.
 * The refetch cancels attention requests in flight, so an older response cannot restore them.
 */
export const dropRunNeeds = (queryClient: QueryClient, runId: RunId) =>
  queryClient.setQueryData<AttentionView>(attentionQuery().queryKey, (attention) =>
    attention === undefined ? attention : withoutRunNeeds(attention, runId),
  );

/**
 * Returns whether the server rejected a Run action because the Run's state no longer allows it, for
 * example approving a Run that another screen already approved.
 */
export const isRunOperationRejected = (error: Error): boolean =>
  isApiError(error, "run.operation_rejected");

const useRefreshRun = () => {
  const queryClient = useQueryClient();
  return (runId: RunId) =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: overviewQuery().queryKey }),
      queryClient.invalidateQueries({ queryKey: deskQuery().queryKey }),
      queryClient.invalidateQueries({
        predicate: (query) =>
          ["Task", "Runs", "Board", "Tasks"].includes(query.meta?.refreshLabel ?? ""),
      }),
      queryClient.invalidateQueries({ queryKey: runDetailKey(runId) }),
    ]);
};

/**
 * Sends Run actions. On success, removes the Run's Needs you entries from the cached attention, then
 * refetches the overview, desk, and Run detail; the mutation stays pending until the refetch ends.
 * An error that `isRunOperationRejected` matches triggers the same refetch.
 */
export const useRunAction = () => {
  const queryClient = useQueryClient();
  const refresh = useRefreshRun();
  return useMutation({
    mutationKey: runActionKey,
    mutationFn: ({ runId, request }: RunActionVariables) =>
      api((client) => {
        if (request.action === "pickOutcome")
          return client.pickOutcome({
            params: { runId },
            payload: { attemptId: request.attemptId, outcome: request.outcome },
          });
        return request.action === "resolveFailure" || request.action === "applyCiLabels"
          ? client[request.action]({ params: { runId }, payload: { attemptId: request.attemptId } })
          : client[request.action]({ params: { runId } });
      }),
    onSuccess: (_, { runId }) => {
      dropRunNeeds(queryClient, runId);
      return refresh(runId);
    },
    onError: (error, { runId }) => (isRunOperationRejected(error) ? refresh(runId) : undefined),
  });
};

export type RunActions = ReturnType<typeof useRunAction>;

/**
 * Returns the action that any screen is sending on `runId`, until its refetch ends, or `undefined`
 * for none or an undefined `runId`: a Run action, or `operation` for an operation call whose
 * parameters name the Run. If several Run actions are pending, returns the latest.
 */
export const usePendingRunAction = (
  runId: RunId | undefined,
): RunActionRequest["action"] | "operation" | undefined => {
  const action = useMutationState<MutationState<unknown, Error, RunActionVariables>>({
    filters: { mutationKey: runActionKey, status: "pending" },
    select: ({ state }) => state,
  })
    .filter(({ variables }) => runId !== undefined && variables?.runId === runId)
    .at(-1)?.variables?.request.action;
  const operations = useMutationState<
    MutationState<unknown, Error, { readonly parameters: Schema.JsonObject }>
  >({
    filters: { mutationKey: operationCallKey, status: "pending" },
    select: ({ state }) => state,
  }).filter(
    ({ variables }) =>
      runId !== undefined &&
      variables !== undefined &&
      operationRun(variables.parameters) === runId,
  );
  return action ?? (operations.length > 0 ? "operation" : undefined);
};

export const unchangedRunAgain = (run: RunView) => ({
  runId: run.id,
  amendment: EditAndRetry.make({ task: AttemptTask.make(run.task), agent: run.agent }),
});

const runAgain = async (runId: RunId, amendment: EditAndRetry | "unchanged") => {
  const payload =
    amendment === "unchanged"
      ? unchangedRunAgain(
          (await viewsApi((client) => readRunDetail(client, runId, ColdTranscriptRequest.make())))
            .run,
        ).amendment
      : amendment;
  return api((client) => client.runAgain({ params: { runId }, payload }));
};

/**
 * Opens a new Run for the Item of a succeeded or canceled Run, with the task and Agent in
 * `amendment`. On success, refetches the overview, desk, and Run detail; the result is the new Run
 * or the cycle budget Ask that blocked it. `mutationKey` lets a remounted component read pending
 * requests with `useMutationState`. `openRun` is called with the new Run's ID after the refetch,
 * even if the sending component has unmounted, but not after the operator left the page or opened
 * the drawer of another Run.
 */
export const useRunAgain = ({
  mutationKey = ["run-again"],
  openRun,
}: {
  readonly mutationKey?: MutationKey;
  readonly openRun: (runId: RunId) => void;
}) => {
  const refresh = useRefreshRun();
  const router = useRouter();
  const place = () => {
    const { location, matches } = router.state;
    // Items of two repositories in one project can have the same path. If the address names no
    // repository, the route resolves it.
    const task = matches.find((match) => match.routeId === "/projects/$project/tasks/$number");
    const repository = location.search.repository ?? task?.loaderData?.repository;
    return {
      pathname: location.pathname,
      repository: repository === undefined ? undefined : canonicalRepositoryName(repository),
      drawer: location.search.run,
    };
  };
  return useMutation({
    mutationKey,
    mutationFn: ({
      runId,
      amendment,
    }: {
      readonly runId: RunId;
      readonly amendment: EditAndRetry | "unchanged";
    }) => runAgain(runId, amendment),
    onMutate: place,
    onSuccess: async (result, { runId }, asked) => {
      await refresh(runId);
      const { pathname, repository, drawer } = place();
      const stayed =
        pathname === asked.pathname &&
        repository === asked.repository &&
        (drawer === undefined || drawer === runId || drawer === asked.drawer);
      if (result._tag === "Claimed" && stayed) openRun(result.runId);
    },
  });
};
