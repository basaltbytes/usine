import type { NeedView } from "@usine/api/needs";
import type { ItemRef } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import { DateTime, Match, Option } from "effect";
import type { ReactNode } from "react";
import { messageText, nextTryLabel, resetsLabel } from "~/lib/needs-you/strings";
import { approvalAskLine } from "~/lib/runs/strings";
import { SeverityIcon } from "~/components/display/severity-icon";

/** What a need's row shows from the need's own fields, in Needs attention and among the dismissed. */
interface NeedRow {
  readonly heading?: string;
  /** The row's detail, when it isn't the notice's sentence as it is. */
  readonly detail?: string;
  /** Shown before the title of an entry without an item, such as a severity icon. */
  readonly icon?: ReactNode;
  readonly loop?: LoopName;
  /** The item of a stream other than GitHub's, which names an entry without a GitHub item. */
  readonly source?: ItemRef | null;
  /** When the condition started, as an ISO 8601 timestamp. */
  readonly since?: string;
  /** A fact shown after the detail, such as when the condition ends. */
  readonly description?: string | null;
}

const titled = ({ notice }: NeedView): NeedRow => ({ heading: notice.title });
const worker = ({ worker }: { readonly worker: string }): NeedRow => ({ heading: worker });
const workerMessage = ({
  worker,
  message,
}: {
  readonly worker: string;
  readonly message: string;
}) => ({
  heading: `${worker} · ${message}`,
});

/** Returns the heading, detail, loop, and times of `need`'s row, from the fields the server sent. */
export const needRow = (need: NeedView): NeedRow =>
  Match.valueTags(need, {
    BackgroundWaitNeed: ({ loop, since, notice }) => ({
      loop,
      heading: notice.title,
      description: notice.message,
      since: DateTime.formatIso(since),
    }),
    ApprovalNeed: ({ loop, source, approvalDecision }) => ({
      heading: source?.label ?? loop,
      loop,
      source,
      description: approvalAskLine(approvalDecision),
    }),
    EffectExpansionFailureNeed: ({ loop, notice }) => ({
      loop,
      heading: notice.title,
      description: messageText(notice.message),
    }),
    EffectFailureNeed: ({ loop, notice }) => ({
      loop,
      heading: notice.title,
      description: notice.message,
    }),
    RunFailureNeed: ({ loop, fixRun, labelChangeFailure, effectFailures, notice }) => ({
      loop,
      description:
        fixRun !== null || labelChangeFailure !== undefined || effectFailures !== undefined
          ? notice.message
          : null,
    }),
    UnconfirmedStopNeed: ({ loop }) => ({ loop }),
    CycleBudgetNeed: ({ ask, itemLabel }) => ({ heading: itemLabel, loop: ask.blockedLoop }),
    SourceFailureNeed: ({ notice, failure }) => ({
      heading: notice.title,
      detail: messageText(notice.message),
      icon: <SeverityIcon severity={notice.severity} />,
      ...Option.match(failure.loop, { onNone: () => ({}), onSome: (loop) => ({ loop }) }),
    }),
    GitHubAccessNeed: titled,
    GitHubAccessCheckFailedNeed: (need) => ({ ...titled(need), since: need.since }),
    GitHubTokenNeed: (need) => ({ ...titled(need), since: need.since }),
    CheckRunsWithheldNeed: titled,
    ProviderCapacityNeed: (need) => ({
      ...titled(need),
      since: need.since,
      description: nextTryLabel(need.nextTryAt),
    }),
    PoolLimitNeed: (need) => ({ ...titled(need), description: resetsLabel(need.resetsAt) }),
    UnconfiguredWorkerNeed: worker,
    WorkerGatewayNeed: worker,
    WorkerPausedNeed: worker,
    WorkerPreflightNeed: workerMessage,
    WorkerQuotaNeed: workerMessage,
    UnresponsiveWorkerNeed: (need) => ({ ...worker(need), since: need.lastAnsweredAt }),
    PermissionRequestNeed: (need) => ({ ...titled(need), since: DateTime.formatIso(need.since) }),
    UpgradeDrainNeed: () => ({}),
    BoardProjectionNeed: () => ({}),
    ConfigFileNeed: () => ({}),
    Unknown: ({ notice }) => ({
      heading: notice.title,
      icon: <SeverityIcon severity={notice.severity} />,
    }),
  });
