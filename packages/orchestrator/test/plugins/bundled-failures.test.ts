import { assert, describe, it } from "@effect/vitest";
import { GitHubLabelName } from "@usine/core/label";
import { RepositoryName } from "@usine/core/repository";
import { Effect, Option } from "effect";
import { LabelPreflightFinding } from "@usine/api/needs";
import { pollCycleReports } from "../../src/plugins/bundled/github/failures.ts";
import { gitHubPlugin } from "../../src/plugins/bundled/github/plugin.ts";
import { PollCycle } from "../../src/plugins/bundled/github/polling-triggers.ts";
import { RepositoryPollFailure } from "@usine/api/needs";
import { pluginFailures } from "../../src/plugins/host/host.ts";
import { SourceFailures } from "../../src/plugins/source/failures.ts";

const repository = RepositoryName.make("acme/api");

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
});
