import { assert, describe, it } from "@effect/vitest";
import { GitHubLabelName } from "@usine/core/label";
import { RepositoryName } from "@usine/core/repository";
import { checkFailureReport, checkRepairs } from "@usine/plugin/host";
import { Effect, Option } from "effect";
import { pollCycleReports } from "../src/failures.ts";
import { gitHubPlugin } from "../src/plugin.ts";
import { LabelFinding, type PollCycle, PollFailure } from "../src/polling/cycle.ts";

const repository = RepositoryName.make("acme/api");

const sso =
  "list issues: GitHub returned HTTP status 403: the organization requires SAML single sign-on for this token. Open https://github.com/orgs/acme/sso?authorization_request=a_b to authorize it; the link expires after one hour.";

/** A cycle of one repository with `failures` and `preflightFindings`. */
const cycleWith = (
  failures: PollCycle["failures"],
  preflightFindings: PollCycle["preflightFindings"] = [],
): PollCycle => ({
  repositories: 1,
  changedItems: 0,
  submissions: [],
  revokedRuns: 0,
  failures,
  preflightFindings,
  nextPollAt: Option.none(),
});

describe("pollCycleReports", () => {
  it.effect("reports a poll cycle's failures with the github catalog and their refusal", () =>
    Effect.gen(function* () {
      const reports = pollCycleReports(
        cycleWith(
          [
            PollFailure.make({ repository, errorTag: "GitHubApiError", message: sso, status: 403 }),
            PollFailure.make({
              repository,
              errorTag: "InvalidGitHubResponseError",
              message: "list issues: unexpected body",
            }),
          ],
          [
            LabelFinding.make({
              repository,
              label: GitHubLabelName.make("ready"),
              errorTag: "GitHubApiError",
              message: "GitHub returned HTTP status 500",
              status: 500,
            }),
          ],
        ),
      );
      const rendered = yield* Effect.forEach(reports, (report) =>
        checkRepairs(gitHubPlugin.operations, report).pipe(
          Effect.andThen(checkFailureReport(gitHubPlugin.messages, report)),
        ),
      );
      assert.deepStrictEqual(
        reports.map(({ code, severity, cause, repairs }, index) => ({
          code,
          title: rendered[index]?.title,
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
        rendered[0]?.message,
        "list issues: GitHub returned HTTP status 403: the organization requires SAML single sign-on for this token. Open https\\://github.com/orgs/acme/sso?authorization\\_request=a\\_b to authorize it; the link expires after one hour.",
      );
    }),
  );

  it("keys a failure by its repository and its error, and a finding by its label", () => {
    const reports = pollCycleReports(
      cycleWith(
        [
          PollFailure.make({
            repository: RepositoryName.make("Acme/API"),
            errorTag: "GitHubTokenUnavailableError",
            message: "gh isn't signed in to github.com.",
          }),
        ],
        [
          LabelFinding.make({
            repository: RepositoryName.make("Acme/API"),
            label: GitHubLabelName.make("ready"),
            errorTag: "GitHubApiError",
            message: "GitHub returned HTTP status 404",
            status: 404,
          }),
        ],
      ),
    );
    assert.deepStrictEqual(
      reports.map(({ key, repository, data, cause }) => ({ key, repository, data, cause })),
      [
        {
          key: 'poll:acme/api:["GitHubTokenUnavailableError","gh isn\'t signed in to github.com."]',
          repository: Option.some(RepositoryName.make("Acme/API")),
          data: {
            repository: "Acme/API",
            errorTag: "GitHubTokenUnavailableError",
            message: "gh isn't signed in to github.com.",
            status: null,
          },
          cause: Option.some({
            _tag: "Refusal" as const,
            errorTag: "GitHubTokenUnavailableError",
            status: Option.none(),
          }),
        },
        {
          key: "label:acme/api:ready",
          repository: Option.some(RepositoryName.make("Acme/API")),
          data: {
            repository: "Acme/API",
            label: "ready",
            errorTag: "GitHubApiError",
            message: "GitHub returned HTTP status 404",
            status: 404,
          },
          cause: Option.some({
            _tag: "Refusal" as const,
            errorTag: "GitHubApiError",
            status: Option.some(404),
          }),
        },
      ],
    );
  });
});
