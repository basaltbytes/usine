import { useQuery } from "@tanstack/react-query";
import type { ConfigurationDraft } from "@usine/api/configuration";
import type { ConfigurationEntityKey } from "@usine/core/configuration";
import { jsonKey } from "@usine/core/json-key";
import type { Schema } from "effect";
import { useEffect, useState } from "react";
import type { FormProblem } from "~/features/configuration/lib/forms";
import { entityDraftQuery } from "~/features/configuration/queries";

/** The draft that an editor holds: the text of the entity's file, or its form JSON. */
export type EditorDraft =
  | { readonly mode: "text"; readonly text: string }
  | { readonly mode: "form"; readonly value: Schema.JsonObject };

/** Returns `draft` as the draft endpoint takes it. */
export const draftPayload = (draft: EditorDraft): ConfigurationDraft =>
  draft.mode === "text" ? { text: draft.text } : { value: draft.value };

/** How long a draft stays unchanged before the server checks it. */
const settleMs = 300;

/**
 * Checks `draft`, a draft of the entity `entity`, with the server once it has been unchanged for
 * 300 ms, and returns the problems of the answer for it. Returns none while a newer draft waits or
 * its answer runs, so an answer for an older draft never shows; the check of a newer draft cancels
 * the request of an older one. `enabled` false checks nothing.
 */
export const useDraftProblems = (
  entity: ConfigurationEntityKey,
  draft: EditorDraft,
  enabled: boolean,
): ReadonlyArray<FormProblem> => {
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
  return settled && !check.isFetching ? (check.data?.problems ?? []) : [];
};
