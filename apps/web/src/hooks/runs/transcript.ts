import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { RunId } from "@usine/core/run";
import { EarlierTranscriptRequest, type TranscriptPageCursor } from "@usine/api/transcript";
import { RunDetailView } from "@usine/api/run";
import { viewsApi } from "~/lib/api";
import { mergeEarlierTranscript } from "~/lib/runs/transcript/cache";
import { readRunDetail, runDetailKey } from "~/lib/runs/queries";

/** Fetches one Attempt's earlier transcript page and merges it into the cached Run detail. */
export const useEarlierTranscript = (runId: RunId) => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (cursor: TranscriptPageCursor) =>
      viewsApi((client) => readRunDetail(client, runId, EarlierTranscriptRequest.make(cursor))),
    onSuccess: (page, cursor) => {
      queryClient.setQueryData<RunDetailView>(runDetailKey(runId), (previous) =>
        previous === undefined ? previous : mergeEarlierTranscript(previous, page, cursor),
      );
    },
  });
};
