import { jsonKey } from "@usine/core/json-key";
import type { GitHubLabelName } from "@usine/core/label";
import { MessageCode } from "@usine/core/message";
import type { RepairAction } from "@usine/core/plugin";
import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import { isAccessRefusal, isTokenUnavailable } from "@usine/github/failure";
import { labelNotCreatedCode } from "@usine/github/items";
import { SourceFailureReport } from "@usine/plugin/host";
import { Option } from "effect";

/** A repository whose poll failed, as the `github` plugin reports it. */
export interface GitHubPollFailure {
  readonly repository: RepositoryName;
  readonly errorTag: string;
  readonly message: string;
  /** The HTTP status of GitHub's answer, when GitHub answered. */
  readonly status?: number;
}

/** A declared label that the `github` plugin couldn't create in a repository. */
export interface GitHubLabelFinding extends GitHubPollFailure {
  readonly label: GitHubLabelName;
}

/** The failures of one poll cycle of the `github` plugin. */
export interface GitHubCycle {
  readonly failures: ReadonlyArray<GitHubPollFailure>;
  readonly preflightFindings: ReadonlyArray<GitHubLabelFinding>;
}

const pollFailedCode = MessageCode.make("github.poll_failed");

const refusal = (failure: GitHubPollFailure) =>
  isAccessRefusal(failure) || isTokenUnavailable(failure)
    ? Option.some({
        _tag: "Refusal" as const,
        errorTag: failure.errorTag,
        status: Option.fromUndefinedOr(failure.status),
      })
    : Option.none();

/** A button for each HTTPS address of `message`, labelled with its host and path. */
const addressRepairs = (message: string): ReadonlyArray<RepairAction> =>
  [...message.matchAll(/https:\/\/\S+/gu)].flatMap(([match]) => {
    const address = match.replace(/[.,;:!?)\]]+$/u, "");
    if (!URL.canParse(address)) return [];
    const url = new URL(address);
    return [
      { _tag: "Open" as const, label: `${url.host}${url.pathname}`.replace(/\/$/u, ""), url },
    ];
  });

/**
 * Returns the reports that the `github` plugin makes of `cycle`, as its source does at the end of
 * a poll cycle, so that a test of the core can fabricate them.
 */
export const gitHubCycleReports = ({
  failures,
  preflightFindings,
}: GitHubCycle): ReadonlyArray<SourceFailureReport> => [
  ...failures.map((failure) =>
    SourceFailureReport.make({
      key: `poll:${canonicalRepositoryName(failure.repository)}:${jsonKey([failure.errorTag, failure.message])}`,
      code: pollFailedCode,
      data: {
        repository: failure.repository,
        errorTag: failure.errorTag,
        message: failure.message,
        status: failure.status ?? null,
      },
      severity: "error",
      repository: Option.some(failure.repository),
      loop: Option.none(),
      repairs: addressRepairs(failure.message),
      cause: refusal(failure),
    }),
  ),
  ...preflightFindings.map((finding) =>
    SourceFailureReport.make({
      key: `label:${canonicalRepositoryName(finding.repository)}:${finding.label}`,
      code: labelNotCreatedCode,
      data: {
        repository: finding.repository,
        label: finding.label,
        errorTag: finding.errorTag,
        message: finding.message,
        status: finding.status ?? null,
      },
      severity: "warning",
      repository: Option.some(finding.repository),
      loop: Option.none(),
      repairs: [
        {
          _tag: "Open",
          label: "Labels",
          url: new URL(`https://github.com/${finding.repository}/labels`),
        },
        ...addressRepairs(finding.message),
      ],
      cause: refusal(finding),
    }),
  ),
];
