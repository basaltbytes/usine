import { isOpenTag } from "@usine/core/run/state";
import { type ColdTranscriptRequest, TailTranscriptRequest } from "@usine/api/transcript";
import { RunDetailView } from "@usine/api/run";
import { mergeTranscript } from "~/lib/runs/transcript/cache";

type DetailRequest = ColdTranscriptRequest | TailTranscriptRequest;

/**
 * Fetches a Run detail page. For a tail request on a Run that can no longer be canceled, reads pages
 * until one is empty, so no events are missed after polling stops.
 */
export const fetchRunDetail = async (
  request: DetailRequest,
  read: (request: DetailRequest) => Promise<RunDetailView>,
): Promise<RunDetailView> => {
  let page = await read(request);
  if (request._tag === "ColdTranscriptRequest") return page;
  let transcript = page.transcript;
  while (!isOpenTag(page.run.state._tag)) {
    const last = page.transcript.at(-1);
    if (last === undefined) break;
    page = await read(TailTranscriptRequest.make({ after: last.sequence }));
    transcript = mergeTranscript(transcript, page.transcript);
  }
  return RunDetailView.make({ ...page, transcript });
};
