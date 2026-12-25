import { AttentionKey, AttentionRevision } from "@usine/core/attention";
import {
  type Action,
  Notice,
  type NoticeSeverity,
  OpenAction,
  type OperationAction,
} from "@usine/core/display";
import { MessageCode } from "@usine/core/message";
import { ProjectId } from "@usine/core/project";
import { coreMessage } from "@usine/api/messages";
import { allowed, refused } from "@usine/core/can";
import { Message } from "@usine/core/message";

/** The text of a need's notice in a fixture: what the server would write for it. */
export interface NoticeText {
  readonly title: string;
  readonly message: string;
  readonly severity?: NoticeSeverity;
  readonly code?: string;
  /** The buttons of the core's operations, which the server puts first. */
  readonly operations?: ReadonlyArray<OperationAction>;
  /** Each button's label and the address that it opens. */
  readonly actions?: ReadonlyArray<readonly [label: string, url: string]>;
}

const answerRequired = refused(coreMessage("supervisor.answer_required", {}));

/**
 * The entries of a need's dismissal that the server sends for each state, with its refusal
 * messages: an active need can be dismissed, a dismissed one can be restored, and a supervisor
 * permission request only goes away with its answer.
 */
const dismissal = {
  active: {
    dismissNeed: allowed,
    undoDismissNeed: refused(
      Message.make({
        code: MessageCode.make("usine.need_not_dismissed"),
        data: {},
        message: "This need isn't dismissed.",
      }),
    ),
  },
  dismissed: {
    dismissNeed: refused(
      Message.make({
        code: MessageCode.make("usine.need_dismissed"),
        data: {},
        message: "This need is already dismissed.",
      }),
    ),
    undoDismissNeed: allowed,
  },
  unanswered: { dismissNeed: answerRequired, undoDismissNeed: answerRequired },
};

/** The entries of a need's `can` for every action that any need kind offers, all allowed. */
const everyNeedAction = {
  approve: allowed,
  intervene: allowed,
  cancel: allowed,
  retry: allowed,
  resolveFailure: allowed,
  applyCiLabels: allowed,
  rerunWorkflow: allowed,
  pickOutcome: allowed,
  resetCycleBudget: allowed,
  discardLeftovers: allowed,
};

/**
 * Returns the fields that the server adds to a need, with literal values: an attention key whose
 * revision is `id`, the projects `projects`, a notice of `text`, and the `can` that the server
 * sends for a need in `state`.
 */
export const completion = (
  id: string,
  text: NoticeText,
  projects: ReadonlyArray<string> = [],
  state: keyof typeof dismissal = "active",
) => ({
  attention: AttentionKey.make({ id, revision: AttentionRevision.make(id) }),
  projects: projects.map((project) => ProjectId.make(project)),
  notice: Notice.make({
    code: MessageCode.make(text.code ?? "usine.fixture"),
    data: {},
    severity: text.severity ?? "error",
    title: text.title,
    message: text.message,
    actions: [
      ...(text.operations ?? []),
      ...(text.actions ?? []).map(([label, url]): Action =>
        OpenAction.make({ label, url: new URL(url) }),
      ),
    ],
  }),
  can: { ...dismissal[state], ...everyNeedAction },
});
