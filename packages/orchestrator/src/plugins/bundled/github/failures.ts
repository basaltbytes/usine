import { jsonKey } from "@usine/core/json-key";
import type { RepairAction } from "@usine/core/plugin";
import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import { SourceFailureReport } from "@usine/plugin/host";
import { Option } from "effect";
import { isAccessRefusal } from "../../../github-access/github-access.ts";
import type { LabelPreflightFinding } from "@usine/api/needs";
import { isTokenUnavailable } from "./polling/token.ts";
import { type PollCycle } from "./polling/cycle.ts";
import { type RepositoryPollFailure } from "@usine/api/needs";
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

const HTTPS_ADDRESS = /https:\/\/\S+/gu;
/** Punctuation that ends a sentence after an address rather than belonging to it. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]]+$/u;

/**
 * Returns a button for each HTTPS address that `message` holds, such as the link of a SAML single
 * sign-on refusal, labelled with its host and path.
 */
const addressRepairs = (message: string): ReadonlyArray<RepairAction> =>
  [...message.matchAll(HTTPS_ADDRESS)].flatMap(([match]) => {
    const address = match.replace(TRAILING_PUNCTUATION, "");
    if (!URL.canParse(address)) return [];
    const url = new URL(address);
    return [
      { _tag: "Open" as const, label: `${url.host}${url.pathname}`.replace(/\/$/u, ""), url },
    ];
  });

/** The button that opens the label settings of `repository` on GitHub. */
const labelsRepair = (repository: RepositoryName): RepairAction => ({
  _tag: "Open",
  label: "Labels",
  url: new URL(`https://github.com/${repository}/labels`),
});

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
      repairs: addressRepairs(failure.message),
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
      repairs: [labelsRepair(finding.repository), ...addressRepairs(finding.message)],
      cause: refusal(finding),
    }),
  ),
];
