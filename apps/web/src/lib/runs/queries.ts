import { keepPreviousData, queryOptions, type QueryClient } from "@tanstack/react-query";
import type { RunId } from "@usine/core/run";
import {
  ColdTranscriptRequest,
  TailTranscriptRequest,
  type TranscriptRequest,
} from "@usine/api/transcript";
import { RunDetailView, type RunView } from "@usine/api/run";
import { api, viewsApi, type ViewsClient } from "~/lib/api";
import { mergeTranscript, RUN_DETAIL_CACHE_STRUCTURAL_SHARING } from "~/lib/runs/transcript/cache";
import { fetchRunDetail } from "~/lib/runs/transcript/fetch";

/** Reads a Run's detail with the transcript page that `query` names. Use it inside `viewsApi`. */
export const readRunDetail = (client: ViewsClient, runId: RunId, query: TranscriptRequest) =>
  client.run({ params: { runId }, query });

export const runDetailKeys = ["run"] as const;
export const runDetailKey = (runId: RunId) => [...runDetailKeys, runId] as const;

export const runDetailQuery = (queryClient: QueryClient, runId: RunId) => {
  const key = runDetailKey(runId);
  return queryOptions({
    queryKey: key,
    queryFn: async () => {
      const previous = queryClient.getQueryData<RunDetailView>(key);
      const cursor = previous?.transcript.at(-1)?.sequence;
      const next = await fetchRunDetail(
        cursor === undefined
          ? ColdTranscriptRequest.make()
          : TailTranscriptRequest.make({ after: cursor }),
        (query) => viewsApi((client) => readRunDetail(client, runId, query)),
      );
      const current = queryClient.getQueryData<RunDetailView>(key);
      if (cursor === undefined || current === undefined) return next;
      return RunDetailView.make({
        ...next,
        transcript: mergeTranscript(current.transcript, next.transcript),
        earlierTranscript: current.earlierTranscript,
      });
    },
    staleTime: 30_000,
    structuralSharing: RUN_DETAIL_CACHE_STRUCTURAL_SHARING,
    meta: {
      refreshLabel: "Run",
      read: { operation: "views.run", params: { runId } },
    },
  });
};

/** Reads a Run without its transcript, for a place that has only its ID. */
export const runBriefQuery = (runId: RunId) =>
  queryOptions({
    queryKey: ["run-brief", runId] as const,
    queryFn: () => api((client) => client.detail({ params: { runId } })),
    staleTime: 30_000,
    meta: { refreshLabel: "Run", read: { operation: "operator.detail", params: { runId } } },
  });

/** The most pages of one text that a read follows; a page ends before 20 KB. */
const TEXT_PAGES = 8;

/**
 * Reads a Run's whole result message or task prompt, page by page. Returns an empty string if the
 * Run has no such text.
 */
export const runTextQuery = (runId: RunId, part: "result" | "task") =>
  queryOptions({
    queryKey: ["run-text", runId, part] as const,
    queryFn: async () => {
      let text = "";
      let offset: number | null = 0;
      for (let page = 0; page < TEXT_PAGES && offset !== null; page += 1) {
        const from: number = offset;
        const read = await api((client) =>
          client.runText({ params: { runId, part }, query: { offset: from } }),
        );
        text += read.text;
        offset = read.nextOffset;
      }
      return text;
    },
    staleTime: 30_000,
    meta: { refreshLabel: "Run", read: { operation: "operator.runText", params: { runId } } },
  });

const LIVE_REFRESH_MILLIS = 30_000;

/**
 * Returns the changes each Attempt made on the Run's GitHub Item. Fetches on mount, when an Attempt
 * starts or ends, and when a change notice identifies the run.
 */
export const runGitHubChangesQuery = (run: Pick<RunView, "id" | "attempts">) => {
  const ended = run.attempts.filter(({ outcome }) => outcome !== null).length;
  return queryOptions({
    queryKey: ["run-github-changes", run.id, run.attempts.length, ended],
    queryFn: () => api((client) => client.githubChanges({ params: { runId: run.id } })),
    placeholderData: keepPreviousData,
    staleTime: LIVE_REFRESH_MILLIS,
    meta: {
      refreshLabel: "GitHub changes",
      read: { operation: "operator.githubChanges", params: { runId: run.id } },
    },
    retry: 1,
  });
};
