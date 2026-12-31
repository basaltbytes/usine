import { harnessPresentations } from "@usine/agents/harness";
import type { Harness } from "@usine/core/agent/brain";
import {
  type Action,
  Notice,
  type NoticeSeverity,
  OpenAction,
  OperationAction,
} from "@usine/core/display";
import { allowed } from "@usine/core/can";
import type { OperationName, SourceFailure } from "@usine/core/plugin";
import type { ApprovalDecision } from "@usine/core/run/approval";
import { type CoreMessageData, type NeedCode, renderCore } from "@usine/api/messages";
import { MessageCode } from "@usine/core/message";
import type { FailureView } from "@usine/api/run";
import type { LabelChangeFailureView } from "@usine/api/needs";
import { DateTime, Match, Option } from "effect";
import { accessProblemNotice } from "../../github-access/explanation.ts";
import type { LoadedPluginOperation } from "../../plugins/operations/operations.ts";
import type { NeedFact, RunFailureFact } from "./fact.ts";

// The notice of each need kind: one code, the data that the code's catalog entry builds its title
// and sentence from, its severity, and the buttons that open its fix.

/** Returns the label of `harness` from the harness catalog, or its ID for an unknown harness. */
const harnessLabel = (harness: Harness): string =>
  harnessPresentations.find(({ id }) => id === harness)?.label ?? harness;

const plural = (count: number, one: string, other: string) => (count === 1 ? one : other);

/** Returns `text` with a final period, unless it already ends a sentence. */
const sentence = (text: string): string => (/[.?!]$/u.test(text) ? text : `${text}.`);

/** Returns `text`, or `-` for an empty text, which a sentence can't be. */
const nonEmpty = (text: string): string => (text === "" ? "-" : text);

const HTTPS_ADDRESS = /https:\/\/\S+/gu;
/** Punctuation that ends a sentence after an address rather than belonging to it. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]]+$/u;

/**
 * Returns a button for each HTTPS address in `text`, such as the SAML single sign-on link of a
 * poll failure, named after the address's host. Punctuation right after an address isn't part of
 * it.
 */
const addressActions = (text: string): ReadonlyArray<Action> =>
  [...text.matchAll(HTTPS_ADDRESS)].flatMap(([match]) => {
    const address = match.replace(TRAILING_PUNCTUATION, "");
    return Option.match(Option.liftThrowable(() => new URL(address))(), {
      onNone: () => [],
      onSome: (url) => [OpenAction.make({ label: `Open ${url.host}`, url })],
    });
  });

const itemAction = (url: string | null | undefined): ReadonlyArray<Action> =>
  url === null || url === undefined
    ? []
    : Option.match(Option.liftThrowable(() => new URL(url))(), {
        onNone: () => [],
        onSome: (address) => [OpenAction.make({ label: "Open item", url: address })],
      });

/**
 * Returns the notice of the core's code `code` with `data`: its title and sentence are those that
 * the code's catalog entry builds from the data.
 */
const notice = <Code extends NeedCode>(
  code: Code,
  severity: NoticeSeverity,
  data: CoreMessageData<Code>,
  actions: ReadonlyArray<Action> = [],
): Notice => {
  const rendered = renderCore(code, data);
  return Notice.make({
    code: MessageCode.make(code),
    severity,
    data: rendered.data,
    title: Option.getOrElse(rendered.title, () => code),
    message: rendered.message,
    actions,
  });
};

const fixRunState = (fixRun: RunFailureFact["fixRun"]) =>
  fixRun === null
    ? { fixRunState: "none" as const, fixRunShortId: "" }
    : { fixRunState: fixRun.state, fixRunShortId: fixRun.runId.slice(0, 8) };

const labelChange = (failure: LabelChangeFailureView | undefined) => {
  if (failure === undefined)
    return {
      labelChange: "none" as const,
      labelMoment: "none" as const,
      labelsAdded: "",
      labelsRemoved: "",
      labelError: "",
    };
  const { moment, added, removed, message } = failure;
  return {
    labelChange:
      added.length > 0 && removed.length > 0
        ? ("both" as const)
        : added.length > 0
          ? ("add" as const)
          : ("remove" as const),
    labelMoment: moment,
    labelsAdded: added.join(", "),
    labelsRemoved: removed.join(", "),
    labelError: message.replace(/\.$/u, ""),
  };
};

/** The failure's own text, as a sentence, and the fields that its kind's sentence names. */
const failureFields = (failure: FailureView) => {
  const none = {
    agent: "",
    harnessLabel: "",
    model: "",
    ceiling: "none" as const,
    maxChildren: 0,
    attemptedChildren: 0,
  };
  return Match.valueTags(failure, {
    GitHubPushFailure: ({ message }) => ({ ...none, detail: sentence(message) }),
    InfraFailure: ({ message }) => ({ ...none, detail: sentence(message) }),
    ProviderCapacityFailure: ({ message }) => ({ ...none, detail: sentence(message) }),
    DefectFailure: ({ message }) => ({ ...none, detail: sentence(message) }),
    AgentFailure: ({ message }) => ({ ...none, detail: sentence(message) }),
    ConfigurationFailure: ({ agent, harness, model, message }) => ({
      ...none,
      detail: sentence(message),
      agent,
      harnessLabel: harnessLabel(harness),
      model,
    }),
    MissingLabelsFailure: ({ message }) => ({ ...none, detail: sentence(message) }),
    BlockedFailure: ({ message }) => ({ ...none, detail: sentence(message) }),
    QuestionFailure: ({ question }) => ({ ...none, detail: sentence(question) }),
    RunawayFailure: ({ ceiling }) => ({
      ...none,
      detail: ceiling,
      ceiling: ceiling === "wall-clock" ? ("wall_clock" as const) : ("tokens" as const),
    }),
    ChildSessionBudgetFailure: ({ attemptedChildren, maxChildren }) => ({
      ...none,
      detail: `${attemptedChildren}/${maxChildren}`,
      maxChildren,
      attemptedChildren,
    }),
  });
};

/** What asks for an approval, or `fallback` for a run without a saved decision. */
const approvalAsk = (
  decision: ApprovalDecision | null,
  fallback: "item" | "none",
): Pick<CoreMessageData<"run.approval_needed">, "shown" | "label" | "actor"> => {
  const label = decision?.askLabel ?? "";
  if (decision === null) return { shown: fallback, label, actor: "" };
  if (decision.basis === "condition-error") return { shown: "condition_error", label, actor: "" };
  if (decision.basis !== "condition") return { shown: decision.basis, label, actor: "" };
  if (label === "") return { shown: "condition", label, actor: "" };
  const actor = decision.labels.find((read) => read.label === label)?.actor ?? "";
  return { shown: actor === "" ? "unknown_actor" : "label", label, actor };
};

const runFailureNotice = ({
  loop,
  repository,
  runId,
  failure,
  fixRun,
  labelChangeFailure,
  effectFailures,
}: RunFailureFact): Notice =>
  notice(
    failure._tag === "QuestionFailure"
      ? "run.question"
      : failure._tag === "BlockedFailure"
        ? "run.blocked"
        : "run.failed",
    "error",
    {
      loop,
      repository,
      runId,
      failure: failure._tag,
      ...failureFields(failure),
      ...fixRunState(fixRun),
      ...labelChange(labelChangeFailure),
      effectErrors: (effectFailures ?? [])
        .map(
          ({ effect, moment, message }) =>
            renderCore("usine.effect_failed", {
              ...labelChange(undefined),
              effect,
              moment,
              message: sentence(message),
            }).message + " ",
        )
        .join(""),
    },
  );

/**
 * Returns the buttons of the repairs of `failure`, in their order: an `Open` repair opens its
 * address, and an `Operation` repair calls its operation of `pluginOperations` through the
 * operations route, with the label and the confirmation of the operation's descriptor, its
 * parameters, and the failure's repository. A repair whose operation no loaded plugin declares
 * gets no button, nor does a repair whose operation runs on a repository when the failure names
 * none, since the operations route refuses that call. An operation's button is allowed here; a
 * member's view gives its `can` for the member who reads.
 */
const repairActions = (
  failure: SourceFailure,
  pluginOperations: ReadonlyMap<OperationName, LoadedPluginOperation>,
): ReadonlyArray<Action> =>
  failure.repairs.flatMap((repair): ReadonlyArray<Action> => {
    if (repair._tag === "Open") return [OpenAction.make({ label: repair.label, url: repair.url })];
    const declared = pluginOperations.get(repair.operation);
    if (declared === undefined) return [];
    const onRepository = declared.descriptor.scope === "repository";
    if (onRepository && Option.isNone(failure.repository)) return [];
    return [
      OperationAction.make({
        label: declared.label,
        operation: repair.operation,
        parameters: repair.parameters,
        repository: onRepository ? failure.repository : Option.none(),
        confirm: declared.descriptor.confirm,
        can: allowed,
      }),
    ];
  });

/**
 * Returns the notice of `need`: its code, data, severity, title, sentence, and the buttons that
 * open its fix, those of a source failure's operations from `pluginOperations`. No sentence holds
 * an instant; a client shows the need's timestamps from its typed fields.
 */
export const needNotice = (
  need: NeedFact,
  pluginOperations: ReadonlyMap<OperationName, LoadedPluginOperation> = new Map(),
): Notice =>
  Match.valueTags(need, {
    GitHubAccessNeed: ({ problem }) => accessProblemNotice(problem),
    GitHubAccessCheckFailedNeed: ({ failures, since, message, errorTag }) =>
      notice("code_host.access_check_failed", "warning", {
        failures,
        since,
        message: message.replace(/\.$/u, ""),
        errorTag,
      }),
    GitHubTokenNeed: ({ message, since }) =>
      notice(
        "code_host.token_unavailable",
        "error",
        { message: nonEmpty(message), since },
        addressActions(message),
      ),
    PermissionRequestNeed: ({ summary, target }) =>
      notice("supervisor.permission_requested", "warning", { summary, target }),
    UpgradeDrainNeed: ({ wait, deferredRuns }) =>
      notice("usine.upgrade_deferring_runs", "warning", {
        target: wait.target,
        since: DateTime.formatIso(wait.since),
        deferredRuns,
      }),
    ProviderCapacityNeed: ({ group, message, since, nextTryAt, waitingRuns }) =>
      notice("usine.provider_at_capacity", "warning", {
        harness: group.harness,
        harnessLabel: harnessLabel(group.harness),
        model: group.model,
        ...Match.valueTags(group.holder, {
          Worker: ({ worker }) => ({ holder: "worker" as const, place: worker }),
          Gateway: ({ destination }) => ({ holder: "gateway" as const, place: destination }),
        }),
        message,
        since,
        nextTryAt,
        waitingRuns,
      }),
    CheckRunsWithheldNeed: ({ loop, check, reason, login }) =>
      notice("code_host.check_runs_withheld", "warning", {
        loop,
        check,
        reason: reason === "personal-identity" ? "personal_identity" : reason,
        login,
      }),
    PoolLimitNeed: ({ label, login, window, usedPercent, resetsAt, pool }) =>
      notice("usine.pool_limit", "warning", {
        pool,
        label,
        login: Option.getOrElse(login, () => ""),
        signedIn: Option.isSome(login),
        window,
        usedPercent: Math.round(usedPercent),
        resetsAt: DateTime.formatIso(resetsAt),
      }),
    CycleBudgetNeed: ({ ask, itemLabel, itemUrl }) =>
      notice(
        "run.cycle_budget_exhausted",
        "information",
        {
          itemLabel,
          repository: ask.repository,
          completedCycles: ask.completedCycles,
          counts: ask.counts.map(({ loop, admitted, refunded }) => ({ loop, admitted, refunded })),
          runsByLoop: ask.counts
            .map(({ loop, admitted, refunded }) =>
              refunded === 0
                ? `${loop}: ${admitted} ${plural(admitted, "run", "runs")}`
                : `${loop}: ${admitted} charged, ${refunded} refunded`,
            )
            .join("; "),
        },
        itemAction(itemUrl),
      ),
    BackgroundWaitNeed: ({ loop, work }) =>
      notice("run.background_wait", "warning", {
        loop,
        work: work
          .map(({ kind, description }) => (description === "" ? kind : `${kind} — ${description}`))
          .join(", "),
      }),
    ApprovalNeed: ({ loop, repository, runId, item, source, approvalDecision }) => {
      const name = item?.title ?? source?.label ?? null;
      const title = name === "" ? null : name;
      return notice(
        "run.approval_needed",
        "information",
        {
          loop,
          repository,
          runId,
          item: name,
          text: title ?? "-",
          ...approvalAsk(approvalDecision, title === null ? "none" : "item"),
        },
        itemAction(item?.url ?? (source === null ? null : Option.getOrNull(source.url)?.href)),
      );
    },
    EffectExpansionFailureNeed: ({ moment, message }) =>
      notice("usine.effect_expansion_failed", "error", { moment, message: sentence(message) }),
    EffectFailureNeed: ({ failure, labelChangeFailure }) =>
      notice("usine.effect_failed", "error", {
        ...labelChange(labelChangeFailure),
        effect: failure.effect,
        moment: failure.moment,
        message: failure.message,
      }),
    RunFailureNeed: runFailureNotice,
    BoardProjectionNeed: ({ failure }) =>
      notice("usine.board_item_unavailable", "error", {
        repository: failure.repository,
        itemKey: failure.itemKey,
        message: failure.message,
      }),
    // The source built the title and the sentence from the catalog entry of the failure's code.
    SourceFailureNeed: ({ failure }) =>
      Notice.make({
        code: MessageCode.make(failure.code),
        severity: failure.severity,
        data: failure.data,
        title: failure.title,
        message: failure.message,
        actions: repairActions(failure, pluginOperations),
      }),
    ConfigFileNeed: ({ kind, error }) =>
      notice("usine.config_file_not_loaded", "error", {
        kind,
        file: error.file,
        message: error.message.replace(/\.$/u, ""),
      }),
    WorkerQuotaNeed: ({ worker, message }) =>
      notice("usine.worker_quota_reached", "warning", { worker, message }),
    WorkerPausedNeed: ({ worker }) => notice("usine.worker_paused", "warning", { worker }),
    WorkerGatewayNeed: ({ worker, message }) =>
      notice("usine.worker_gateway_outdated", "error", { worker, message }),
    WorkerPreflightNeed: ({ worker, message }) =>
      notice("usine.worker_preflight_failed", "error", { worker, message }),
    UnconfiguredWorkerNeed: ({ worker, attempts, running }) =>
      notice("usine.worker_unconfigured", "error", { worker, attempts, running }),
    UnresponsiveWorkerNeed: ({ worker, lastAnsweredAt, attempts }) =>
      notice("usine.worker_unresponsive", "error", {
        worker,
        lastAnsweredAt,
        attempts: attempts.length,
      }),
    UnconfirmedStopNeed: ({ loop, repository, runId, attemptNumber, worker }) =>
      notice("usine.stop_unconfirmed", "error", {
        loop,
        repository,
        runId,
        attemptNumber,
        worker,
      }),
  });
