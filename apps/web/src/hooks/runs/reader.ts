import { useQuery } from "@tanstack/react-query";
import type { RunDetailView } from "@usine/api/run";
import { useHarnessLabel } from "~/lib/configuration/capabilities";
import { runGitHubChangesQuery } from "~/lib/runs/queries";
import { withGitHubChanges } from "~/lib/runs/transcript/document/github-changes";
import { readerDocument } from "~/lib/runs/transcript/document/model";
import { projectTranscript } from "~/lib/runs/transcript/model";

/**
 * Returns what the transcript reader shows for a Run: its Attempts as one document with the
 * GitHub changes of each, the newest transcript sequence, and a number that changes whenever a row
 * changes size or content.
 */
export const useRunReader = (detail: RunDetailView) => {
  const { run } = detail;
  const githubChanges = useQuery(runGitHubChangesQuery(run));
  const harnessLabel = useHarnessLabel();
  const earlierUnloaded = new Set(detail.earlierTranscript.map(({ attemptId }) => attemptId));
  const document = withGitHubChanges(
    readerDocument(
      projectTranscript(
        detail.transcript,
        run.attempts,
        detail.sessionState,
        earlierUnloaded,
        harnessLabel,
      ),
      run.attempts,
      detail.transcript,
      harnessLabel,
    ),
    new Map(githubChanges.data?.attempts.map(({ attemptId, changes }) => [attemptId, changes])),
    earlierUnloaded,
  );
  const through = detail.transcript.reduce<RunDetailView["transcript"][number]["sequence"] | null>(
    (latest, event) => (latest === null || event.sequence > latest ? event.sequence : latest),
    null,
  );
  const revision =
    detail.transcript.length +
    run.attempts.filter(({ outcome }) => outcome !== null).length +
    document.chapters.reduce(
      (count, { rows }) =>
        count +
        rows.filter(
          ({ _tag }) => _tag === "GitHubChange" || _tag === "BoardMove" || _tag === "LoopLabels",
        ).length,
      0,
    );
  return { document, through, revision, githubChanges };
};
