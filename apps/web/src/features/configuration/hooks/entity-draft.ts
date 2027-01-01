import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ConfigurationDraft } from "@usine/api/configuration";
import type { ConfigurationEntityKey } from "@usine/core/configuration";
import { jsonKey } from "@usine/core/json-key";
import type { Schema } from "effect";
import { useEffect, useState } from "react";
import type { FormProblem } from "~/features/configuration/lib/forms";
import { entityDraftQuery } from "~/features/configuration/queries";
import { rejectionMessage } from "~/lib/api";

/** The draft that an editor holds: the text of the entity's file, or its form JSON. */
export type EditorDraft =
  | {
      readonly mode: "text";
      readonly text: string;
      /** The form JSON that `text` was written from, until someone edits the text. */
      readonly source?: Schema.JsonObject;
    }
  | { readonly mode: "form"; readonly value: Schema.JsonObject };

/** Returns `draft` as the draft endpoint takes it. */
export const draftPayload = (draft: EditorDraft): ConfigurationDraft =>
  draft.mode === "text" ? { text: draft.text } : { value: draft.value };

/** How long a draft stays unchanged before the server checks it. */
const settleMs = 300;

/** The server's check of an editor's current draft. */
export type DraftCheck = {
  /** The problems of the answer for the current draft. */
  readonly problems: ReadonlyArray<FormProblem>;
  /** The message of the failed request for the current draft, or `null`. */
  readonly failure: string | null;
  /**
   * Checks the current draft at once, and resolves with the problems of its answer, or with none
   * when checking is off. Rejects when the request fails or a newer draft cancels it.
   */
  readonly checkNow: () => Promise<ReadonlyArray<FormProblem>>;
};

/**
 * Checks `draft`, a draft of the entity `entity`, with the server once it has been unchanged for
 * 300 ms. Shows no problem or failure while a newer draft waits or its answer runs, so an answer
 * for an older draft never shows; the check of a newer draft cancels the request of an older one.
 * `enabled` false checks nothing.
 */
export const useDraftCheck = (
  entity: ConfigurationEntityKey,
  draft: EditorDraft,
  enabled: boolean,
): DraftCheck => {
  const client = useQueryClient();
  const payload = draftPayload(draft);
  // Drafts are compared by content: the caller can build an equal one at each render.
  const key = jsonKey(payload);
  const [checked, setChecked] = useState({ key, payload });
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Debounces the server's draft check with a browser timer.
  useEffect(() => {
    const timer = setTimeout(() => setChecked({ key, payload }), settleMs);
    return () => clearTimeout(timer);
  }, [key]);
  const settled = enabled && checked.key === key;
  const check = useQuery({ ...entityDraftQuery(entity, checked.payload), enabled: settled });
  const answered = settled && !check.isFetching;
  return {
    problems: answered ? (check.data?.problems ?? []) : [],
    failure: answered && check.isError ? rejectionMessage(check.error) : null,
    checkNow: async () => {
      if (!enabled) return [];
      // Shows the answer that this check fetches.
      setChecked({ key, payload });
      const answer = await client.fetchQuery(entityDraftQuery(entity, payload));
      return answer.problems;
    },
  };
};
