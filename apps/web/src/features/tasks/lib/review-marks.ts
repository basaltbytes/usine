import type { WalkthroughHost } from "@balade/viewer";
import type { RunId } from "@usine/core/run";
import type { StepOutputName } from "@usine/core/step/output";
import { walkthroughApi } from "~/lib/api";

type ReviewMarks = NonNullable<WalkthroughHost["reviewState"]>;

/**
 * Loads and saves the signed-in member's review marks on output `name` of run `runId`. The server
 * refuses marks whose stamp isn't the output's commit, so use it only for an output with a commit.
 */
export const reviewMarks = (runId: RunId, name: StepOutputName): ReviewMarks => ({
  load: (signal) => walkthroughApi((client) => client.review({ params: { runId, name } }), signal),
  save: (state, signal) =>
    walkthroughApi(
      (client) => client.saveReview({ params: { runId, name }, payload: state }),
      signal,
    ).then(() => undefined),
});
