import type { ManagedRepo } from "@usine/config/factory";
import type { LoadedInstance } from "@usine/config/instance";
import type { LoopFile } from "@usine/config/loop";
import { matchesLoop } from "@usine/config/project";
import { sameAgent } from "@usine/core/agent";
import { canonicalRepositoryName } from "@usine/core/repository";
import type { Submission } from "@usine/engine/engine";
import {
  type AdmissionSettings,
  savedSettings,
  TriggerCondition,
  TriggerRecheck,
} from "@usine/engine/trigger-condition";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import {
  ChangedIssue,
  ChangedPullRequest,
  GitHubPolling,
  PullRequestSnapshot,
} from "@usine/github/polling";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { CurrentInstance } from "./current-instance/current-instance.ts";
import { needsCiFix } from "./plugins/bundled/github/polling/ci-fix-state.ts";
import { evaluateTrigger } from "./plugins/intake/evaluation.ts";
import { repositoryFailureLogFields } from "./plugins/bundled/github/polling/cycle.ts";
import {
  loopSettings,
  recordedPrompt,
  resolveTriggerLoop,
  withGeneratedInstructions,
} from "./trigger-submission.ts";
import { GitHubItemKey } from "@usine/core/item";
import { GitHubIdentity } from "@usine/github/identity";
import { bundledApprovalNotes } from "./plugins/bundled/bundled.ts";
import { StreamCatalog } from "@usine/config/stream";

const decodeItemKey = Schema.decodeUnknownOption(GitHubItemKey);

const logFields = (submission: Submission) => ({
  loop: submission.loop,
  repository: submission.repository,
  itemKey: submission.itemKey,
});

/**
 * Re-evaluates a queued Event's trigger against a fresh GitHub snapshot of its Item. Returns
 * `ItemGone` if the Item no longer exists, and `Undetermined` when the Item's labels don't decode,
 * on any other GitHub failure, or after five seconds. A queued trigger match keeps its saved settings and takes the loaded
 * definition of its Loop's Agent, so a run held for the Agent's configuration opens with the
 * corrected Agent. A queued CI fix keeps its recorded prompt and failure evidence; its approval,
 * Agent, models, permissions, CI policy, generated CI instructions, outcome labels, and
 * cycle limit follow its Loop's current configuration. The settings don't depend on the Item, so an
 * `Undetermined` recheck carries them too.
 */
export const triggerConditionLayer: Layer.Layer<
  TriggerCondition,
  never,
  CurrentInstance | ExpressionEngine | GitHubIdentity | GitHubPolling | StreamCatalog
> = Layer.effect(
  TriggerCondition,
  Effect.gen(function* () {
    const github = yield* GitHubPolling;
    const expressions = yield* ExpressionEngine;
    const streams = yield* StreamCatalog;
    const identity = yield* GitHubIdentity;
    const instances = yield* CurrentInstance;

    /** Returns the descriptor of `loop`'s stream, which the parser registered for a loaded loop. */
    const descriptorOf = (loop: LoopFile) =>
      Option.match(streams.get(loop.trigger.on), {
        onNone: () =>
          Effect.die(
            `A loaded loop listens to ${loop.trigger.on}, which isn't a registered stream`,
          ),
        onSome: Effect.succeed,
      });

    /** Returns the CI fix's current Loop settings, or `None` if the Loop lost its Agent. */
    const withCurrentSettings = Effect.fn("TriggerCondition.withCurrentSettings")(function* (
      instance: LoadedInstance,
      loop: LoopFile,
      repository: ManagedRepo,
      submission: Submission,
    ) {
      const resolved = yield* Effect.result(resolveTriggerLoop(instance, loop));
      if (Result.isFailure(resolved)) {
        yield* Effect.logWarning("Queued CI fix's Loop lost its rostered Agent; revoking it", {
          ...logFields(submission),
          agent: resolved.failure.agent,
          errorTag: resolved.failure._tag,
        });
        return Option.none<AdmissionSettings>();
      }
      const stream = yield* descriptorOf(loop);
      const settings = yield* loopSettings(
        expressions,
        (policy) =>
          bundledApprovalNotes(identity.kind, loop.trigger.on)(policy, submission.event.payload),
        stream,
        resolved.success,
        repository,
        submission.event.payload,
      );
      const recorded = recordedPrompt(submission);
      yield* Effect.logInfo("Queued CI fix takes its Loop's current settings", {
        ...logFields(submission),
        approval: settings.approval,
        agent: settings.agent.name,
        permissions: settings.permissions,
        cycleLimit: Option.getOrNull(settings.cycleLimit),
        removedCiInstructions: recorded.removed,
        removedLabelInstructions: recorded.removedLabelInstructions,
        ciInstructions: Option.isSome(settings.ciPolicy) ? "appended" : "none",
        labelInstructions: Option.isSome(resolved.success.loop.labels) ? "appended" : "none",
      });
      if (recorded.removed === "none" && Option.isSome(submission.ciPolicy)) {
        yield* Effect.logWarning(
          "Queued CI fix's task doesn't end with known CI instructions; none were removed",
          { ...logFields(submission), appendsCiInstructions: Option.isSome(settings.ciPolicy) },
        );
      }
      return Option.some<AdmissionSettings>({
        ...settings,
        ...withGeneratedInstructions(recorded.prompt, resolved.success.loop),
      });
    });

    /**
     * Returns the trigger match's saved settings with the loaded definition of its Loop's Agent, or
     * with its saved Agent if the roster no longer has the Loop's Agent.
     */
    const withLoadedAgent = Effect.fn("TriggerCondition.withLoadedAgent")(function* (
      instance: LoadedInstance,
      loop: LoopFile,
      submission: Submission,
    ) {
      const saved = savedSettings(submission);
      const resolved = yield* Effect.result(resolveTriggerLoop(instance, loop));
      if (Result.isFailure(resolved)) {
        yield* Effect.logWarning(
          "Queued trigger match's Loop lost its rostered Agent; it keeps its saved Agent",
          { ...logFields(submission), agent: resolved.failure.agent },
        );
        return saved;
      }
      const loaded = resolved.success.agent;
      if (sameAgent(saved.agent, loaded)) return saved;
      yield* Effect.logInfo("Queued trigger match takes the loaded definition of its Agent", {
        ...logFields(submission),
        savedAgent: saved.agent.name,
        savedModel: saved.agent.brain.model,
        agent: loaded.name,
        model: loaded.brain.model,
      });
      return { ...saved, agent: loaded } satisfies AdmissionSettings;
    });

    const evaluate = Effect.fn("TriggerCondition.evaluate")(function* (
      loop: LoopFile,
      repository: ManagedRepo,
      submission: Submission,
      settings: AdmissionSettings,
    ) {
      const fields = logFields(submission);
      const matches = TriggerRecheck.Matches({ settings });
      const stream = yield* descriptorOf(loop);
      if (stream.subject === "none") return matches;
      const item = decodeItemKey(submission.itemKey);
      if (Option.isNone(item)) {
        yield* Effect.logWarning(
          "Queued Event's Item key is not a GitHub Item; opening as before",
          fields,
        );
        return matches;
      }
      const [, , number] = item.value;
      const changed = stream.pullRequest
        ? ChangedPullRequest.make({ number, updatedAt: submission.event.receivedAt })
        : ChangedIssue.make({ number, updatedAt: submission.event.receivedAt });
      const snapshot = yield* github.snapshot(repository.name, changed);
      if (Option.isSome(submission.ciFailureHead)) {
        if (!Schema.is(PullRequestSnapshot)(snapshot)) {
          yield* Effect.logInfo("Queued CI fix no longer belongs to a pull request", {
            ...fields,
            head: submission.ciFailureHead.value,
          });
          return TriggerRecheck.NoLongerMatches();
        }
        const holds =
          snapshot.payload.headRefOid === submission.ciFailureHead.value &&
          needsCiFix(snapshot.payload);
        yield* Effect.logInfo("Queued CI fix rechecked against its recorded head", {
          ...fields,
          head: submission.ciFailureHead.value,
          holds,
          mergeable: snapshot.payload.mergeable,
          checkState: snapshot.payload.statusCheckRollup?.state ?? "absent",
        });
        return holds ? matches : TriggerRecheck.NoLongerMatches();
      }
      const verdict = yield* evaluateTrigger(loop, repository, snapshot.payload).pipe(
        Effect.provideService(ExpressionEngine, expressions),
        Effect.provideService(StreamCatalog, streams),
      );
      yield* Effect.logInfo("Queued Event re-evaluated against the Item's current state", {
        ...fields,
        item: number,
        contentHash: snapshot.contentHash,
        holds: verdict === "matched",
        reason: verdict,
      });
      return verdict === "matched" ? matches : TriggerRecheck.NoLongerMatches();
    });

    const recheck = Effect.fn("TriggerCondition.recheck")(function* (submission: Submission) {
      const fields = logFields(submission);
      yield* Effect.annotateCurrentSpan(fields);
      const instance = yield* instances.get;
      const loop = instance.loops.find(({ name }) => name === submission.loop);
      if (loop === undefined) {
        yield* Effect.logInfo("Queued Event belongs to a Loop that is no longer loaded", fields);
        return TriggerRecheck.NoLongerMatches();
      }
      const repository = instance.config.repos.find(
        ({ name }) =>
          canonicalRepositoryName(name) === canonicalRepositoryName(submission.repository),
      );
      if (repository === undefined || !matchesLoop(instance.config, loop, repository)) {
        yield* Effect.logInfo("Queued Event's repository is no longer watched by its Loop", {
          ...fields,
          managed: repository !== undefined,
        });
        return TriggerRecheck.NoLongerMatches();
      }
      const settings = Option.isSome(submission.ciFailureHead)
        ? yield* withCurrentSettings(instance, loop, repository, submission)
        : yield* Effect.asSome(withLoadedAgent(instance, loop, submission));
      if (Option.isNone(settings)) return TriggerRecheck.NoLongerMatches();
      // Bound the GitHub read so a stalled request cannot retain the closed Run's continuation
      // and block the Item or an operator retry.
      return yield* evaluate(loop, repository, submission, settings.value).pipe(
        Effect.timeout("5 seconds"),
        Effect.catchTags({
          GitHubItemNotFoundError: (error) =>
            Effect.logInfo("Queued Event's Item is gone from GitHub; its Events are revoked", {
              ...fields,
              item: error.item,
              errorTag: error._tag,
              message: error.message,
            }).pipe(Effect.as(TriggerRecheck.ItemGone())),
          InvalidItemLabelsError: (error) =>
            Effect.logWarning("Trigger re-check could not read the Item's labels", {
              ...fields,
              errorTag: error._tag,
              message: error.message,
            }).pipe(Effect.as(TriggerRecheck.Undetermined({ settings: settings.value }))),
        }),
        Effect.catch((error) =>
          Effect.logWarning("Trigger re-check could not read the Item's current state", {
            ...fields,
            ...(error._tag === "TimeoutError"
              ? { errorTag: error._tag, message: "Trigger re-check exceeded five seconds" }
              : repositoryFailureLogFields(error)),
          }).pipe(Effect.as(TriggerRecheck.Undetermined({ settings: settings.value }))),
        ),
      );
    });

    return {
      recheck: (submission: Submission) =>
        recheck(submission).pipe(Effect.provideService(StreamCatalog, streams)),
    };
  }),
);
