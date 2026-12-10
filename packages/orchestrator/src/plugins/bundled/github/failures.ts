import { jsonKey } from "@usine/core/json-key";
import { canonicalRepositoryName } from "@usine/core/repository";
import { SourceFailureReport } from "@usine/plugin/host";
import { Option } from "effect";
import { isAccessRefusal } from "../../../github-access/github-access.ts";
import type { LabelPreflightFinding } from "../../../label-reconciler.ts";
import { isTokenUnavailable, type PollCycle, type RepositoryPollFailure } from "./polling/cycle.ts";
import { labelNotCreated, pollFailed } from "./messages.ts";

/**
 * The refusal that GitHub gave a request, which an entry about the credential that sent it
 * explains: an access refusal of the App, or the personal token that can't be used.
 */
const refusal = (failure: RepositoryPollFailure | LabelPreflightFinding) =>
  isAccessRefusal(failure) || isTokenUnavailable(failure)
    ? Option.some({
        _tag: "Refusal" as const,
        errorTag: failure.errorTag,
        status: Option.fromUndefinedOr(failure.status),
      })
    : Option.none();

/** Returns the failure reports of a poll cycle: its repository failures and its label findings. */
export const pollCycleReports = (cycle: PollCycle): ReadonlyArray<SourceFailureReport> => [
  ...cycle.failures.map((failure) =>
    SourceFailureReport.make({
      key: `poll:${canonicalRepositoryName(failure.repository)}:${jsonKey([failure.errorTag, failure.message])}`,
      code: pollFailed.code,
      data: {
        repository: failure.repository,
        errorTag: failure.errorTag,
        message: failure.message,
        status: failure.status ?? null,
      },
      severity: "error",
      repository: Option.some(failure.repository),
      loop: Option.none(),
      repairs: [],
      cause: refusal(failure),
    }),
  ),
  ...cycle.preflightFindings.map((finding) =>
    SourceFailureReport.make({
      key: `label:${canonicalRepositoryName(finding.repository)}:${finding.label}`,
      code: labelNotCreated.code,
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
      repairs: [],
      cause: refusal(finding),
    }),
  ),
];
