import { useQuery } from "@tanstack/react-query";
import type { ConfigurationDraft } from "@usine/api/configuration";
import type { EffortMode } from "@usine/core/agent/model-catalog";
import type { ConfigurationEntityKey } from "@usine/core/configuration";
import { type EditorDraft, draftPayload } from "~/features/configuration/hooks/entity-draft";
import { withBrainEffort } from "~/features/configuration/lib/brain";
import { sameJson } from "~/features/configuration/lib/flow/save";
import { entityDraftQuery } from "~/features/configuration/queries";
import { rejectionMessage } from "~/lib/api";
import { useSettledCatalog } from "~/lib/configuration/model-catalog";

/** A draft with the effort that its model chooses. */
export type FollowedDraft = {
  /** The draft to show. Its text can be older than `payload` until the server writes the new one. */
  readonly shown: EditorDraft;
  /** The draft as the server takes it, for a save, a check, or a switch of the editor. */
  readonly payload: ConfigurationDraft;
  /** The message of the failed request for the new text, or `null`. */
  readonly failure: string | null;
  /** Whether the shown text waits for the new one. An edit would bring the old effort back. */
  readonly rewriting: boolean;
  /** Whether `payload` can't be saved yet: the catalog of an agent or the new text is pending. */
  readonly waiting: boolean;
};

/**
 * Returns `draft`, a draft of `entity`, as the member sees and saves it: while `effort` is
 * automatic, with the default effort of its model. A text that nobody edited follows the form that
 * it was written from, so a catalog that loads later changes its effort too.
 */
export const useFollowedDraft = (
  entity: ConfigurationEntityKey,
  draft: EditorDraft,
  effort: EffortMode,
): FollowedDraft => {
  const catalog = useSettledCatalog();
  const source = draft.mode === "form" ? draft.value : draft.source;
  const value =
    source === undefined || catalog === undefined
      ? source
      : withBrainEffort(catalog, entity.kind, source, effort);
  const rewritten =
    draft.mode === "text" &&
    source !== undefined &&
    value !== undefined &&
    !sameJson(value, source);
  const written = useQuery({
    ...entityDraftQuery(entity, { value: value ?? {} }),
    enabled: rewritten,
  });
  const rewriting = rewritten && written.isPending;
  const progress = {
    failure: rewritten && written.isError ? rejectionMessage(written.error) : null,
    rewriting,
    waiting: rewriting || (entity.kind === "agent" && catalog === undefined),
  };
  if (value === undefined || (draft.mode === "text" && !rewritten))
    return { shown: draft, payload: draftPayload(draft), ...progress };
  return {
    shown:
      draft.mode === "form"
        ? { mode: "form", value }
        : { mode: "text", text: written.data?.text ?? draft.text },
    payload: { value },
    ...progress,
  };
};
