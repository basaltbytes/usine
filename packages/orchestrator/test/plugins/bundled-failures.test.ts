import { assert, describe, it } from "@effect/vitest";
import { GitHubLabelName } from "@usine/core/label";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { DateTime, Effect, Option } from "effect";
import { LabelPreflightFinding } from "@usine/api/needs";
import { pollCycleReports } from "../../src/plugins/bundled/github/failures.ts";
import { gitHubPlugin } from "../../src/plugins/bundled/github/plugin.ts";
import { PollCycle } from "../../src/plugins/bundled/github/polling-triggers.ts";
import { RepositoryPollFailure } from "@usine/api/needs";
import { scheduleCycleReports } from "../../src/plugins/bundled/schedule/failures.ts";
import { schedulePlugin } from "../../src/plugins/bundled/schedule/plugin.ts";
import { ScheduleCronFailure, ScheduleTickFailure } from "@usine/api/needs";
import { ScheduleCycle } from "../../src/plugins/bundled/schedule/triggers.ts";
import { pluginFailures } from "../../src/plugins/host/host.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";

const repository = RepositoryName.make("acme/api");
const loop = LoopName.make("nightly");

const stored = (plugin: string) =>
  SourceFailures.use(({ current }) => current).pipe(
    Effect.map((failures) =>
      failures.filter((failure) => failure.plugin === plugin).map(({ failure }) => failure),
    ),
  );

const sso =
  "list issues: GitHub returned HTTP status 403: the organization requires SAML single sign-on for this token. Open https://github.com/orgs/acme/sso?authorization_request=a_b to authorize it; the link expires after one hour.";

describe("The bundled plugins' failures", () => {
  it.effect("report a poll cycle's failures with the github catalog and their refusal", () =>
    Effect.gen(function* () {
      const store = yield* SourceFailures;
      const cycle = PollCycle.make({
        repositories: 1,
        changedItems: 0,
        submissions: [],
        revokedRuns: 0,
        failures: [
          RepositoryPollFailure.make({
            repository,
            errorTag: "GitHubApiError",
            message: sso,
            status: 403,
          }),
          RepositoryPollFailure.make({
            repository,
            errorTag: "InvalidGitHubResponseError",
            message: "list issues: unexpected body",
          }),
        ],
        preflightFindings: [
          LabelPreflightFinding.make({
            repository,
            label: GitHubLabelName.make("ready"),
            errorTag: "GitHubApiError",
            message: "GitHub returned HTTP status 500",
            status: 500,
          }),
        ],
        nextPollAt: Option.none(),
      });
      yield* pluginFailures(gitHubPlugin, store).replace(pollCycleReports(cycle));
      const failures = yield* stored("github");
      assert.deepStrictEqual(
        failures.map(({ code, title, severity, cause, repairs }) => ({
          code,
          title,
          severity,
          cause,
          repairs: repairs.map((repair) =>
            repair._tag === "Open" ? [repair.label, repair.url.href] : [repair.operation],
          ),
        })),
        [
          {
            code: "github.poll_failed",
            title: "Polling acme/api failed",
            severity: "error",
            cause: Option.some({
              _tag: "Refusal" as const,
              errorTag: "GitHubApiError",
              status: Option.some(403),
            }),
            repairs: [
              [
                "github.com/orgs/acme/sso",
                "https://github.com/orgs/acme/sso?authorization_request=a_b",
              ],
            ],
          },
          {
            code: "github.poll_failed",
            title: "Polling acme/api failed",
            severity: "error",
            cause: Option.none(),
            repairs: [],
          },
          {
            code: "github.label_not_created",
            title: "Label ready not created in acme/api",
            severity: "warning",
            cause: Option.none(),
            repairs: [["Labels", "https://github.com/acme/api/labels"]],
          },
        ],
      );
      // The address stays text that GFM links as written, without the escapes' backslashes.
      assert.strictEqual(
        failures[0]?.message,
        "list issues: GitHub returned HTTP status 403: the organization requires SAML single sign-on for this token. Open https\\://github.com/orgs/acme/sso?authorization\\_request=a\\_b to authorize it; the link expires after one hour.",
      );
    }).pipe(Effect.provide(SourceFailures.layer)),
  );

  it.effect("report a schedule cycle's failures with the schedule catalog", () =>
    Effect.gen(function* () {
      const store = yield* SourceFailures;
      const cycle = ScheduleCycle.make({
        loops: 1,
        fanout: 1,
        submissions: [],
        skipped: 0,
        alreadyFired: 0,
        failures: [
          ScheduleCronFailure.make({ loop, cron: "0 0 30 2 *", tz: "UTC", message: "no date" }),
          ScheduleTickFailure.make({
            loop,
            repository,
            scheduledAt: DateTime.makeUnsafe("2026-12-10T00:00:00Z"),
            errorTag: "EnginePersistenceError",
            message: "database is locked",
          }),
        ],
        nextTickAt: Option.none(),
      });
      yield* pluginFailures(schedulePlugin, store).replace(scheduleCycleReports(cycle));
      const failures = yield* stored("schedule");
      assert.deepStrictEqual(
        failures.map(({ code, title, message, loop: name, repository: where }) => ({
          code,
          title,
          message,
          loop: name,
          repository: where,
        })),
        [
          {
            code: "schedule.cron_failed",
            title: "nightly: schedule not computed",
            message: "usine couldn't compute the times of 0 0 30 2 \\* in UTC: no date",
            loop: Option.some(loop),
            repository: Option.none(),
          },
          {
            code: "schedule.tick_failed",
            title: "nightly: tick failed in acme/api",
            message: "database is locked",
            loop: Option.some(loop),
            repository: Option.some(repository),
          },
        ],
      );
    }).pipe(Effect.provide(SourceFailures.layer)),
  );
});
