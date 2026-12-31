import { runCan } from "~/lib/testing/run-can";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { AgentName } from "@usine/core/agent";
import { rawItemRef, ItemKey, ItemRef, PullRequestNumber } from "@usine/core/item";
import { PluginName, StreamName } from "@usine/core/plugin";
import { RepositoryName } from "@usine/core/repository";
import { runState } from "~/lib/testing/run-state";
import { LoopName } from "@usine/core/loop";
import { RunId } from "@usine/core/run";
import { ApprovalDecision, ApprovalLabel } from "@usine/core/run/approval";
import { RunView } from "@usine/api/run";
import { BoardItemLink } from "@usine/api/board";
import { ApprovalNeed } from "@usine/api/needs";
import { Option } from "effect";
import { coreAction } from "~/lib/display/fixture";
import { completion } from "./fixture";

export const repository = RepositoryName.make("approval/project");
export const runId = RunId.make("approval-run");
export const loop = LoopName.make("start-dev");
const approvalDecision = ApprovalDecision.make({
  required: true,
  basis: "condition",
  condition: 'item.labelEvents["ready-for-agent"].actor.type != "User"',
  error: null,
  askLabel: "ready-for-agent",
  labels: [
    ApprovalLabel.make({ label: "ready-for-agent", actor: "usine-phildl", actorType: "Bot" }),
  ],
});
/** What asks for the approval, as the server's notice and the web's rows say it. */
export const approvalReason = "ready-for-agent added by usine-phildl";
export const waiting = RunView.make({
  item: rawItemRef(ItemKey.make("github:approval/project:367")),
  agentBrain: BrainSpec.make({
    harness: Harness.make("codex"),
    model: ModelId.make("test-model"),
    effort: Effort.make("high"),
  }),
  id: runId,
  itemKey: ItemKey.make("github:approval/project:367"),
  repository,
  loop,
  agent: AgentName.make("developer"),
  state: runState("Waiting"),
  loopPaused: false,
  openedAt: "2026-10-21T14:40:00Z",
  closedAt: null,
  task: "Complete the issue",
  attempts: [],
  approval: null,
  approvalDecision,
  runAgain: null,
  resultMessage: null,
  pullRequestUrl: null,
  failureUnresolved: false,
  can: runCan({
    approve: true,
    cancel: true,
    runAgain: false,
    retry: false,
    retryWithCurrentAgent: false,
    editAndRetry: false,
    resolveFailure: false,
  }),
});
export const running = RunView.make({
  ...waiting,
  state: runState("Running"),
  can: runCan({ approve: false }, waiting.can),
});

/** The approval of run `id`, which is about the item of `about` at `url`. */
const approvalNeed = (
  id: RunId,
  about: Pick<ApprovalNeed, "item"> & Partial<Pick<ApprovalNeed, "source">>,
  url: string,
) =>
  ApprovalNeed.make({
    id: `approval-${id}`,
    repository,
    runId: id,
    approvalDecision,
    loop,
    ...about,
    ...completion(`approval-${id}`, {
      severity: "information",
      title: `${loop}: approval needed`,
      message: approvalReason,
      operations: [coreAction("usine.approve", { runId: id }, {})],
      actions: [["Open item", url]],
    }),
  });

/** The approval of run `id` on issue `number`. */
export const approvalOf = (id: RunId, number: number, title: string) => {
  const url = `https://github.com/approval/project/issues/${number}`;
  const item = BoardItemLink.make({
    itemKey: ItemKey.make(`github:approval/project:${number}`),
    kind: "issue",
    number: PullRequestNumber.make(number),
    title,
    url,
    state: "issue-open",
  });
  return approvalNeed(id, { item }, url);
};

/** The approval of run `id` on Sentry issue `number`, which Sentry's plugin names `label`. */
export const sentryApprovalOf = (id: RunId, number: number, label: string) => {
  const url = `https://acme.sentry.io/issues/${number}/`;
  const source = ItemRef.make({
    key: ItemKey.make(`sentry:acme:${number}`),
    source: PluginName.make("sentry"),
    stream: StreamName.make("sentry.issue"),
    label,
    url: Option.some(new URL(url)),
  });
  return approvalNeed(id, { item: null, source }, url);
};
