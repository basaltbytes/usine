import { EffectRegistry } from "@usine/config/effect";
import { CodeHost } from "@usine/executor";
import type { ManagedRepo } from "@usine/config/factory";
import type { LoadedInstance } from "@usine/config/instance";
import type { LoopFile } from "@usine/config/loop";
import { StreamCatalog } from "@usine/config/stream";
import { GitHubItemKey } from "@usine/github/item";
import type { CommitSha } from "@usine/core/repository";
import type { Submission } from "@usine/engine/engine";
import { type AdmissionSettings, TriggerRecheck } from "@usine/engine/trigger-condition";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import { GitHubIdentity } from "@usine/github/identity";
import { ChangedPullRequest, GitHubPolling, PullRequestSnapshot } from "@usine/github/polling";
import { Context, Effect, Layer, Option, Result, Schema } from "effect";
import { gitHubPullRequest, needsCiFix, pullRequestStreamName } from "@usine/github/items";
import { itemApprovalNotes } from "../item-labels.ts";
import { repositoryFailureLogFields } from "../repository-failure.ts";
import {
  LABEL_INSTRUCTIONS,
  loopSettings,
  recordedPrompt,
  resolveTriggerLoop,
  withGeneratedInstructions,
} from "../trigger-submission.ts";

const decodeGitHubItemKey = Schema.decodeUnknownOption(GitHubItemKey);

const ciFixLogFields = (submission: Submission) => ({
  loop: submission.loop,
  repository: submission.repository,
  itemKey: submission.itemKey,
});

/**
 * Rechecks a queued CI fix when the Run ahead of it closes, against a fresh GitHub snapshot of its
 * pull request: the fix holds while the pull request's head is the recorded one and still needs a
 * fix. The fix keeps its recorded prompt and failure evidence; its approval, Agent, models,
 * permissions, CI policy, generated CI instructions, outcome labels, and cycle limit follow its
 * Loop's current configuration, which don't depend on the pull request, so an `Undetermined`
 * recheck carries them too.
 */
export class CiFixRecheck extends Context.Service<
  CiFixRecheck,
  {
    /**
     * Rechecks `submission`, a queued CI fix of `loop` on `repository`, which the caller found
     * loaded and watched in `instance`. Returns `NoLongerMatches` when the Loop lost its Agent, the
     * Item is no longer a pull request, its head moved, or its CI no longer needs a fix;
     * `ItemGone` when GitHub no longer has it; and `Undetermined` on any other GitHub failure or
     * after five seconds.
     */
    readonly recheck: (
      instance: LoadedInstance,
      loop: LoopFile,
      repository: ManagedRepo,
      submission: Submission,
    ) => Effect.Effect<TriggerRecheck>;
  }
>()("@usine/orchestrator/ci/fix-recheck/CiFixRecheck") {
  static readonly layer = Layer.effect(
    CiFixRecheck,
    Effect.gen(function* () {
      const effects = yield* EffectRegistry;
      const github = yield* GitHubPolling;
      const expressions = yield* ExpressionEngine;
      const streams = yield* StreamCatalog;
      const codeHost = yield* CodeHost;
      const identity = yield* GitHubIdentity;

      /** Returns the CI fix's current Loop settings, or `None` if the Loop lost its Agent. */
      const currentSettings = Effect.fn("CiFixRecheck.currentSettings")(function* (
        instance: LoadedInstance,
        loop: LoopFile,
        repository: ManagedRepo,
        submission: Submission,
      ) {
        const resolved = yield* Effect.result(resolveTriggerLoop(instance, loop));
        if (Result.isFailure(resolved)) {
          yield* Effect.logWarning("Queued CI fix's Loop lost its rostered Agent; revoking it", {
            ...ciFixLogFields(submission),
            agent: resolved.failure.agent,
            errorTag: resolved.failure._tag,
          });
          return Option.none<AdmissionSettings>();
        }
        const stream = yield* Option.match(streams.get(loop.trigger.on), {
          onNone: () =>
            Effect.die(
              `A loaded loop listens to ${loop.trigger.on}, which isn't a registered stream`,
            ),
          onSome: Effect.succeed,
        });
        const settings = yield* loopSettings(
          expressions,
          (policy) =>
            itemApprovalNotes(identity.kind, loop.trigger.on)(policy, submission.event.payload),
          stream,
          resolved.success,
          repository,
          submission.event.payload,
        );
        const recorded = recordedPrompt(submission);
        const generated = withGeneratedInstructions(
          recorded.prompt,
          resolved.success.loop,
          effects,
          stream,
        );
        yield* Effect.logInfo("Queued CI fix takes its Loop's current settings", {
          ...ciFixLogFields(submission),
          approval: settings.approval,
          agent: settings.agent.name,
          permissions: settings.permissions,
          cycleLimit: Option.getOrNull(settings.cycleLimit),
          removedCiInstructions: recorded.removed,
          removedLabelInstructions: recorded.removedLabelInstructions,
          ciInstructions: Option.isSome(settings.ciPolicy) ? "appended" : "none",
          labelInstructions: Option.exists(generated.effectInstructions, (text) =>
            text.includes(LABEL_INSTRUCTIONS),
          )
            ? "appended"
            : "none",
        });
        if (recorded.removed === "none" && Option.isSome(submission.ciPolicy)) {
          yield* Effect.logWarning(
            "Queued CI fix's task doesn't end with known CI instructions; none were removed",
            {
              ...ciFixLogFields(submission),
              appendsCiInstructions: Option.isSome(settings.ciPolicy),
            },
          );
        }
        return Option.some<AdmissionSettings>({
          ...settings,
          ...generated,
        });
      });

      /** Compares the pull request's current head and CI with the fix's recorded head. */
      const holds = Effect.fn("CiFixRecheck.holds")(function* (
        repository: ManagedRepo,
        submission: Submission,
        head: CommitSha,
        settings: AdmissionSettings,
      ) {
        const fields = ciFixLogFields(submission);
        const item = decodeGitHubItemKey(submission.itemKey);
        if (Option.isNone(item)) {
          yield* Effect.logWarning(
            "Queued Event's Item key is not a GitHub Item; opening as before",
            fields,
          );
          return TriggerRecheck.Matches({ settings });
        }
        const [, , number] = item.value;
        const snapshot = yield* github.snapshot(
          repository.name,
          ChangedPullRequest.make({ number, updatedAt: submission.event.receivedAt }),
        );
        if (!Schema.is(PullRequestSnapshot)(snapshot)) {
          yield* Effect.logInfo("Queued CI fix no longer belongs to a pull request", {
            ...fields,
            head,
          });
          return TriggerRecheck.NoLongerMatches();
        }
        const stillFailing = snapshot.payload.headRefOid === head && needsCiFix(snapshot.payload);
        yield* Effect.logInfo("Queued CI fix rechecked against its recorded head", {
          ...fields,
          head,
          holds: stillFailing,
          mergeable: snapshot.payload.mergeable,
          checkState: snapshot.payload.statusCheckRollup?.state ?? "absent",
        });
        if (!stillFailing) return TriggerRecheck.NoLongerMatches();
        const size = Option.map(
          gitHubPullRequest(pullRequestStreamName, snapshot.payload),
          (reading) => reading.size,
        );
        return TriggerRecheck.Matches({ settings, size });
      });

      const recheck = Effect.fn("CiFixRecheck.recheck")(
        function* (
          instance: LoadedInstance,
          loop: LoopFile,
          repository: ManagedRepo,
          submission: Submission,
        ) {
          const fields = ciFixLogFields(submission);
          yield* Effect.annotateCurrentSpan(fields);
          if (Option.isNone(submission.ciFailureHead))
            return yield* Effect.die("A CI fix recheck needs the fix's recorded head");
          const head = submission.ciFailureHead.value;
          const settings = yield* currentSettings(instance, loop, repository, submission);
          if (Option.isNone(settings)) return TriggerRecheck.NoLongerMatches();
          const undetermined = TriggerRecheck.Undetermined({ settings: settings.value });
          // Bound the GitHub read so a stalled request cannot retain the closed Run's continuation
          // and block the Item or an operator retry.
          return yield* holds(repository, submission, head, settings.value).pipe(
            Effect.timeout("5 seconds"),
            Effect.catchTag("GitHubItemNotFoundError", (error) =>
              Effect.logInfo("Queued Event's Item is gone from GitHub; its Events are revoked", {
                ...fields,
                item: error.item,
                errorTag: error._tag,
                message: error.message,
              }).pipe(Effect.as(TriggerRecheck.ItemGone())),
            ),
            Effect.catch((error) =>
              Effect.logWarning("Trigger re-check could not read the Item's current state", {
                ...fields,
                ...(error._tag === "TimeoutError"
                  ? { errorTag: error._tag, message: "Trigger re-check exceeded five seconds" }
                  : repositoryFailureLogFields(error)),
              }).pipe(Effect.as(undetermined)),
            ),
          );
        },
        Effect.provideService(StreamCatalog, streams),
        Effect.provideService(CodeHost, codeHost),
      );

      return { recheck };
    }),
  );
}
