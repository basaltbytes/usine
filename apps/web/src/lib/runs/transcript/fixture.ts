import { AgentName } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, ParentSession, type AgentSessionEvent } from "@usine/core/agent/session";
import { AttemptId, AttemptNumber, AttemptTask, TranscriptSequence } from "@usine/core/attempt";
import { sessionEventView } from "@usine/api/session";
import { brainView } from "@usine/api/brain";
import { rawItemRef, ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { AttemptView, CanceledAttemptView, LocalWorkerAccess, RunView } from "@usine/api/run";
import { SessionEventPayload, TranscriptEventView } from "@usine/api/transcript";
import { runCan } from "~/lib/testing/run-can";
import { runState } from "~/lib/testing/run-state";

export const attemptId = AttemptId.make("attempt");
export const parent = ParentSession.make({
  id: AgentSessionId.make("parent"),
  agent: AgentName.make("developer"),
  brain: BrainSpec.make({
    harness: Harness.make("codex"),
    model: ModelId.make("gpt-5"),
    options: { effort: Effort.make("high") },
  }),
});
/** Returns the transcript payload of `event`, as the server sends it. */
export const sessionPayload = (event: AgentSessionEvent) =>
  SessionEventPayload.make({ event: sessionEventView(event) });
export const record = (sequence: number, event: AgentSessionEvent) =>
  TranscriptEventView.make({
    sequence: TranscriptSequence.make(sequence),
    attemptId,
    receivedAt: new Date(Date.UTC(2026, 8, 6, 12, 0, sequence)).toISOString(),
    direction: "outbound",
    payload: sessionPayload(event),
  });

export const liveAttempt = AttemptView.make({
  id: attemptId,
  number: AttemptNumber.make(1),
  worker: WorkerName.make("local"),
  workerAccess: LocalWorkerAccess.make(),
  brain: brainView(parent.brain),
  task: AttemptTask.make("Read the conversation"),
  agent: parent.agent,
  operatorIntervened: false,
  startedAt: new Date(Date.UTC(2026, 8, 6, 12, 0, 0)).toISOString(),
  outcome: null,
  endedAt: null,
  salvage: null,
});
export const endedAttempt = AttemptView.make({
  ...liveAttempt,
  outcome: CanceledAttemptView.make({}),
  endedAt: new Date(Date.UTC(2026, 8, 6, 12, 30, 0)).toISOString(),
});
export const runView = (id: RunId, attempts: ReadonlyArray<AttemptView>) =>
  RunView.make({
    item: rawItemRef(ItemKey.make("item")),
    agentBrain: brainView(parent.brain),
    id,
    itemKey: ItemKey.make("item"),
    loop: LoopName.make("implement"),
    repository: RepositoryName.make("basaltbytes/usine"),
    agent: parent.agent,
    state: runState("Running"),
    loopPaused: false,
    openedAt: new Date(Date.UTC(2026, 8, 6, 12, 0, 0)).toISOString(),
    closedAt: null,
    task: "Read the conversation",
    attempts,
    approval: null,
    runAgain: null,
    resultMessage: null,
    pullRequestUrl: null,
    failureUnresolved: false,
    can: runCan({
      approve: false,
      retry: false,
      retryWithCurrentAgent: false,
      editAndRetry: false,
      resolveFailure: false,
      cancel: true,
      intervene: true,
      runAgain: false,
    }),
  });
