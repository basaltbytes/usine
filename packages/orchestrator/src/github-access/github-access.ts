import { InstanceScope } from "@usine/core/access";
import { ChangeBus } from "@usine/core/changes";
import { jsonKey } from "@usine/core/json-key";
import {
  type AccessInspectionError,
  AccessProblem,
  type AccessReport,
  GitHubAccessInspector,
  accessProblemKey,
} from "@usine/github/diagnosis";
import { Context, Duration, Effect, Layer, Option, Queue, Ref, Schema, Semaphore } from "effect";
import { CurrentInstance } from "../current-instance/current-instance.ts";

/** The wait before the next check while the latest report has no problem. */
const CLEAR_INTERVAL = Duration.minutes(15);
/** The wait before the next check while the latest report has a problem, or after a failed check. */
const PROBLEM_INTERVAL = Duration.seconds(60);
/** The longest wait between a hint and the check that it requests. */
const HINT_DELAY = Duration.seconds(30);

/** The error tags of a GitHub refusal that an access problem can explain. */
const ACCESS_REFUSALS: ReadonlySet<string> = new Set([
  "GitHubApiError",
  "InstallationDiscoveryError",
  "AppPermissionError",
]);

/** Whether a failure with the tag `errorTag` can come from a GitHub access problem. */
export const isAccessRefusal = (errorTag: string): boolean => ACCESS_REFUSALS.has(errorTag);

// Problems are already validated; their key is derived synchronously.
// @effect-diagnostics-next-line schemaSync:off
const encodeProblems = Schema.encodeSync(Schema.Array(AccessProblem));

/** A key that changes whenever `problems` changes, including a problem's details. */
export const problemsKey = (problems: ReadonlyArray<AccessProblem>): string =>
  jsonKey(encodeProblems(problems));

/**
 * Checks the GitHub App's access to the registry repositories in the background, and keeps the
 * latest report for Needs attention.
 */
export class GitHubAccess extends Context.Service<
  GitHubAccess,
  {
    /** The latest completed check, or `None` before the first check ends. */
    readonly latest: Effect.Effect<Option.Option<AccessReport>>;
    /** Checks now, one check at a time. A failed check keeps the previous report. */
    readonly check: Effect.Effect<AccessReport, AccessInspectionError>;
    /**
     * Requests a check within 30 seconds; the hints in that time share one check. Does nothing
     * while the latest report has a problem, which brings a check every 60 seconds.
     */
    readonly hint: Effect.Effect<void>;
  }
>()("@usine/orchestrator/github-access/github-access/GitHubAccess") {
  /**
   * Checks at startup, then 15 minutes after a check without a problem, 60 seconds after a check
   * with a problem or a failed check, and within 30 seconds of a hint while no problem is known.
   * Reads the registry at each check, and publishes an attention change when the problems change.
   */
  static readonly layer: Layer.Layer<GitHubAccess, never, GitHubAccessInspector | CurrentInstance> =
    Layer.effect(
      GitHubAccess,
      Effect.gen(function* () {
        const inspector = yield* GitHubAccessInspector;
        const instances = yield* CurrentInstance;
        const bus = yield* ChangeBus;
        const latest = yield* Ref.make(Option.none<AccessReport>());
        const inspecting = yield* Semaphore.make(1);
        const hints = yield* Queue.dropping<void>(1);

        const record = Effect.fnUntraced(function* (report: AccessReport) {
          const previous = yield* Ref.getAndSet(latest, Option.some(report));
          const before = Option.match(previous, {
            onNone: () => [],
            onSome: ({ problems }) => problems,
          });
          const keys = report.problems.map(accessProblemKey);
          const earlier = new Set(before.map(accessProblemKey));
          const fields = {
            problems: keys,
            added: keys.filter((key) => !earlier.has(key)),
            removed: [...earlier].filter((key) => !keys.includes(key)),
            covered: report.covered.length,
          };
          const changed = problemsKey(before) !== problemsKey(report.problems);
          if (changed) {
            yield* bus.publish([
              { audience: InstanceScope.make(), target: { kind: "attention", id: "instance" } },
            ]);
          }
          if (changed || Option.isNone(previous)) {
            yield* Effect.logInfo(
              report.problems.length === 0
                ? "Checked GitHub App access; no problem found"
                : "Checked GitHub App access; the problems changed",
              fields,
            );
          } else {
            yield* Effect.logDebug("Checked GitHub App access; the problems are unchanged", fields);
          }
        });

        const check = Effect.gen(function* () {
          const { config } = yield* instances.get;
          const registry = config.repos.map(({ name }) => name);
          yield* Effect.annotateCurrentSpan({ repositories: registry.length });
          const report = yield* inspector.inspect(registry);
          yield* record(report);
          return report;
        }).pipe(
          Effect.tapError((error) =>
            Effect.logWarning("Could not check GitHub App access; keeping the previous report", {
              errorTag: error._tag,
              message: error.message,
            }),
          ),
          inspecting.withPermits(1),
          Effect.withSpan("GitHubAccess.check"),
        );

        const nextCheck = (report: AccessReport) =>
          report.problems.length === 0 ? CLEAR_INTERVAL : PROBLEM_INTERVAL;

        // A hint received while waiting brings the check forward; hints until it starts share it.
        const cycle = Effect.gen(function* () {
          yield* Queue.clear(hints);
          const wait = yield* check.pipe(
            Effect.map(nextCheck),
            Effect.orElseSucceed(() => PROBLEM_INTERVAL),
          );
          yield* Queue.take(hints).pipe(
            Effect.andThen(Effect.sleep(HINT_DELAY)),
            Effect.timeoutOrElse({ duration: wait, orElse: () => Effect.void }),
          );
        });
        yield* cycle.pipe(Effect.forever, Effect.forkScoped);

        // While a problem is known, checks already run every 60 seconds, and each poll cycle's
        // refusals come from that problem.
        const hint = Effect.gen(function* () {
          const current = yield* Ref.get(latest);
          if (Option.exists(current, ({ problems }) => problems.length > 0)) return;
          if (yield* Queue.offer(hints, undefined)) {
            yield* Effect.logDebug("GitHub access check requested within 30 seconds");
          }
        }).pipe(Effect.withSpan("GitHubAccess.hint"));

        return { latest: Ref.get(latest), check, hint };
      }),
    );
}
