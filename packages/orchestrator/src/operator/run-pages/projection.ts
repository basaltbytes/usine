import { AgentSessionId } from "@usine/core/agent/session";
import { AttemptId, AttemptNumber } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { RunId } from "@usine/core/run";
import { TranscriptSequence } from "@usine/engine/transcript";
import { fillText, jsonBytes, PAGE_BYTES, textStart } from "../page.ts";
import {
  TextExcerptView,
  RunTextPart,
  RunTextPageView,
  TranscriptTextView,
  RunTranscriptCursor,
  RunTranscriptPageView,
} from "./view.ts";

/** The most UTF-16 code units of a text that a run brief shows. */
const EXCERPT_LENGTH = 1_500;

/** Returns the excerpt of `text` that a run brief shows. */
export const textExcerpt = (text: string) =>
  TextExcerptView.make({ text: textStart(text, EXCERPT_LENGTH), length: text.length });

/** Returns the page of `text` from `offset` that fits `PAGE_BYTES` of JSON. */
export const runTextPage = (
  runId: RunId,
  part: RunTextPart,
  attemptId: AttemptId | null,
  text: string,
  offset: number,
): RunTextPageView => {
  const view = (slice: string, start: number) => {
    const end = start + slice.length;
    return RunTextPageView.make({
      runId,
      part,
      attemptId,
      text: slice,
      offset: start,
      length: text.length,
      nextOffset: end < text.length ? end : null,
    });
  };
  // `fillText` measures the view without text, whose `nextOffset` can have fewer digits.
  const bytes = PAGE_BYTES - String(text.length).length;
  const [page] = fillText([{ text, view }], offset, 0, false, bytes).views;
  return page ?? view("", Math.min(offset, text.length));
};

/** A transcript entry with its kind, session, and JSON text, before paging. */
export interface TranscriptText {
  readonly sequence: TranscriptSequence;
  readonly receivedAt: string;
  readonly direction: AttemptChannel.Direction;
  readonly kind: string;
  readonly session: AgentSessionId | null;
  readonly text: string;
}

/** The transcript page envelope's JSON bytes, with a cursor as wide as any the page can have. */
export const transcriptPageBytes = (runId: RunId, attemptId: AttemptId, number: AttemptNumber) =>
  jsonBytes(
    RunTranscriptPageView.make({
      runId,
      attemptId,
      attemptNumber: number,
      entries: [],
      next: RunTranscriptCursor.make({
        attempt: attemptId,
        before: TranscriptSequence.make(Number.MAX_SAFE_INTEGER),
        offset: Number.MAX_SAFE_INTEGER,
      }),
    }),
  );

/** Returns the page entries of `texts`, newest first, as `fillText` takes them. */
export const transcriptEntries = (texts: ReadonlyArray<TranscriptText>) =>
  texts.map((entry) => ({
    text: entry.text,
    view: (part: string, offset: number) =>
      TranscriptTextView.make({ ...entry, text: part, offset, length: entry.text.length }),
  }));
