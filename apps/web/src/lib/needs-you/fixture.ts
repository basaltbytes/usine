import { AttentionKey, AttentionRevision } from "@usine/core/attention";
import { type Action, Notice, type NoticeSeverity, OpenAction } from "@usine/core/display";
import { MessageCode } from "@usine/core/message";
import { ProjectId } from "@usine/core/project";
import { allowed } from "@usine/core/can";

/** The text of a need's notice in a fixture: what the server would write for it. */
export interface NoticeText {
  readonly title: string;
  readonly message: string;
  readonly severity?: NoticeSeverity;
  readonly code?: string;
  /** Each button's label and the address that it opens. */
  readonly actions?: ReadonlyArray<readonly [label: string, url: string]>;
}

/** A need's `can` that allows its dismissal and every action that any need kind offers. */
const everyNeedAction = {
  dismissNeed: allowed,
  undoDismissNeed: allowed,
  approve: allowed,
  cancel: allowed,
  retry: allowed,
  resolveFailure: allowed,
  applyCiLabels: allowed,
  pickOutcome: allowed,
  resetCycleBudget: allowed,
  discardLeftovers: allowed,
};

/**
 * Returns the fields that the server adds to a need, with literal values: an attention key whose
 * revision is `id`, the projects `projects`, and a notice of `text`.
 */
export const completion = (id: string, text: NoticeText, projects: ReadonlyArray<string> = []) => ({
  attention: AttentionKey.make({ id, revision: AttentionRevision.make(id) }),
  projects: projects.map((project) => ProjectId.make(project)),
  notice: Notice.make({
    code: MessageCode.make(text.code ?? "usine.fixture"),
    data: {},
    severity: text.severity ?? "error",
    title: text.title,
    message: text.message,
    actions: (text.actions ?? []).map(([label, url]): Action =>
      OpenAction.make({ label, url: new URL(url) }),
    ),
  }),
  can: everyNeedAction,
});
