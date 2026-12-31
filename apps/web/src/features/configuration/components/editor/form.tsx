import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ShouldBlockFn } from "@tanstack/react-router";
import type {
  ConfigurationEntityKey,
  ConfigurationRevisionNumber,
} from "@usine/core/configuration";
import type { ConfigurationEntityView } from "@usine/api/configuration";
import { isApiError } from "@usine/api/errors";
import type { EffortMode } from "@usine/core/agent/model-catalog";
import { Schema } from "effect";
import { CommandButton } from "~/components/command-palette/button";
import { ErrorAlert } from "~/components/error-alert";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { EntityFields, hasEntityFields } from "~/features/configuration/components/forms/entity";
import { LeaveGuard } from "~/features/configuration/components/leave-guard";
import {
  type EditorDraft,
  draftPayload,
  useDraftCheck,
} from "~/features/configuration/hooks/entity-draft";
import { withBrainEffort } from "~/features/configuration/lib/brain";
import type { FormProblem } from "~/features/configuration/lib/forms";
import { sameJson } from "~/features/configuration/lib/flow/save";
import {
  entityDraftQuery,
  newConfigurationSaveId,
  useConfigurationWrite,
} from "~/features/configuration/queries";
import { editorCopy, formCopy } from "~/features/configuration/strings";
import { rejectionMessage } from "~/lib/api";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { modelCatalogQuery } from "~/lib/configuration/model-catalog";
import { Conflict } from "./conflict";
import { WriteFailure } from "./failure";
import { SaveProgress } from "./save-progress";
import { SourceEditor } from "./source";

/** An entity as the editor loads it: its form JSON, its text, and the revision they are at. */
export type EditorBase = {
  /** The form JSON, or null for a kind without a form or a value that the form can't show. */
  readonly value: Schema.JsonObject | null;
  readonly text: string;
  readonly number: ConfigurationRevisionNumber;
};

/**
 * Returns the base of a stored entity: a quarantined loop opens as text, since its stored value
 * doesn't load.
 */
export const storedBase = (view: ConfigurationEntityView): EditorBase => ({
  value:
    view.quarantine === undefined && Schema.is(Schema.JsonObject)(view.value) ? view.value : null,
  text: view.text,
  number: view.number,
});

const startDraft = (base: EditorBase): EditorDraft =>
  base.value === null ? { mode: "text", text: base.text } : { mode: "form", value: base.value };

/** Whether `draft` differs from `base`: by value in the form, by text in the text editor. */
const differs = (draft: EditorDraft, base: EditorBase) =>
  draft.mode === "form"
    ? base.value === null || !sameJson(draft.value, base.value)
    : draft.text !== base.text;

type ConfigurationEditorFormProps = {
  readonly entity: ConfigurationEntityKey;
  /** The entity to start from; its value opens in the form when the kind has one. */
  readonly initial: EditorBase;
  /** Whether the entity doesn't exist yet, so that its form chooses defaults. */
  readonly creating?: boolean;
  /**
   * For a form that stays on its page: Save needs a change to the draft, and the second button is
   * Discard changes, which needs one too.
   */
  readonly requireChange?: boolean;
  /** Returns whether a navigation drops the draft. The editor then asks first if it changed. */
  readonly dropsDraft?: ShouldBlockFn | undefined;
  /** Called at each change to the draft. */
  readonly onEdit?: () => void;
  readonly onSaved: () => void;
  readonly cancel: () => void;
};

/**
 * Edits an entity in its form or as text. Switching asks the server for the other form, and a
 * save is one request; while the person types, the server checks the draft and its problems show
 * at their fields, except in a loop's form, which checks the loop with `checkLoop`.
 */
export const ConfigurationEditorForm = (props: ConfigurationEditorFormProps) => {
  const capabilities = useQuery(capabilitiesQuery());
  if (capabilities.isError) return <ErrorAlert message={capabilities.error.message} />;
  if (capabilities.data === undefined) return <p role="status">{editorCopy.loading}</p>;
  const hasForm =
    capabilities.data.formKinds.includes(props.entity.kind) && hasEntityFields(props.entity.kind);
  return <EditorForm {...props} hasForm={hasForm} />;
};

const EditorForm = ({
  entity,
  initial,
  creating = false,
  requireChange = false,
  dropsDraft,
  onEdit,
  onSaved,
  cancel,
  hasForm,
}: ConfigurationEditorFormProps & { readonly hasForm: boolean }) => {
  const client = useQueryClient();
  const [base, setBase] = useState<EditorBase>(hasForm ? initial : { ...initial, value: null });
  const [edited, setEdited] = useState<EditorDraft>(() => startDraft(base));
  /** Who chooses the effort of the draft's brain. A stored entity has the one of its member. */
  const [effort, setEffort] = useState<EffortMode>(creating ? "automatic" : "explicit");
  const catalog = useQuery(modelCatalogQuery()).data;
  const editor: EditorDraft =
    edited.mode === "form" && catalog !== undefined
      ? { mode: "form", value: withBrainEffort(catalog, entity.kind, edited.value, effort) }
      : edited;
  const [draft, setDraft] = useState<string | null>(null);
  /** The problems that stopped the last switch to the form. */
  const [switchProblems, setSwitchProblems] = useState<readonly FormProblem[]>([]);
  /** The message of the last draft request that failed. */
  const [draftFailure, setDraftFailure] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const write = useConfigurationWrite();
  const changed = differs(editor, base);
  const typed = useDraftCheck(
    entity,
    editor,
    hasForm && changed && !(editor.mode === "form" && entity.kind === "loop"),
  );
  const changeDraft = (next: EditorDraft) => {
    setEdited(next);
    setSwitchProblems([]);
    if (isApiError(write.error, "configuration.invalid")) write.reset();
    onEdit?.();
  };
  const readDraft = (from: EditorDraft) =>
    client.fetchQuery({ ...entityDraftQuery(entity, draftPayload(from)), staleTime: 0 });
  const failDraft = (cause: unknown) => setDraftFailure(rejectionMessage(cause));
  const switchMode = () => {
    setDraftFailure(null);
    setSwitchProblems([]);
    return readDraft(editor).then((answer) => {
      if (editor.mode === "form") {
        // An unchanged value keeps the text that it was loaded with.
        changeDraft({ mode: "text", text: changed ? answer.text : base.text });
      } else if (answer.value === null)
        setSwitchProblems(
          answer.problems.length > 0
            ? answer.problems
            : [{ path: [], message: editorCopy.unreadable }],
        );
      else changeDraft({ mode: "form", value: answer.value });
    }, failDraft);
  };
  const stale = isApiError(write.error, "configuration.stale_revision");
  const refused = isApiError(write.error, "configuration.invalid")
    ? write.error.data.problems.filter((problem) => problem.entity.key === entity.key)
    : [];
  const problems = [...switchProblems, ...typed.problems];
  return (
    <form
      className="flex w-full min-w-0 max-w-3xl flex-col gap-5"
      noValidate
      onKeyDown={(event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          event.currentTarget.requestSubmit();
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (write.isPending || stale || (requireChange && !changed)) return;
        const save = newConfigurationSaveId();
        const payload =
          editor.mode === "text"
            ? { text: editor.text, expected: base.number, message, save }
            : { value: editor.value, expected: base.number, message, save };
        write.mutate({ action: "save", key: entity, payload }, { onSuccess: onSaved });
      }}
    >
      {dropsDraft !== undefined && <LeaveGuard unsaved={changed} drops={dropsDraft} />}
      {hasForm && (
        <CommandButton
          command={editor.mode === "form" ? formCopy.text : formCopy.form}
          type="button"
          variant="ghost"
          className="self-start"
          disabled={write.isPending}
          onClick={() => void switchMode()}
        >
          {editor.mode === "form" ? formCopy.text : formCopy.form}
        </CommandButton>
      )}
      {draftFailure !== null && <ErrorAlert message={draftFailure} />}
      {draftFailure === null && typed.failure !== null && <ErrorAlert message={typed.failure} />}
      {editor.mode === "text" && problems.length > 0 && <Problems problems={problems} />}
      <fieldset disabled={write.isPending} className="min-w-0">
        {editor.mode === "text" ? (
          <SourceEditor
            value={editor.text}
            onChange={(text) => {
              // The member sees the effort in the text that they edit.
              setEffort("explicit");
              changeDraft({ mode: "text", text });
            }}
            disabled={write.isPending}
          />
        ) : (
          <EntityFields
            key={base.number}
            entity={entity}
            value={editor.value}
            onChange={(value, mode = effort) => {
              setEffort(mode);
              changeDraft({ mode: "form", value });
            }}
            problems={[...problems, ...refused]}
          />
        )}
      </fieldset>
      {write.isError &&
        (isApiError(write.error, "configuration.stale_revision") ? (
          <Conflict
            entity={entity}
            before={base.text}
            number={write.error.data.current}
            reload={(current) => {
              const next = {
                ...current,
                value:
                  hasForm && Schema.is(Schema.JsonObject)(current.value) ? current.value : null,
              };
              setDraftFailure(null);
              if (editor.mode === "text") setDraft(editor.text);
              else void readDraft(editor).then(({ text }) => setDraft(text), failDraft);
              setEdited(startDraft(next));
              setEffort("explicit");
              setBase(next);
              setSwitchProblems([]);
              write.reset();
            }}
          />
        ) : (
          <WriteFailure error={write.error} />
        ))}
      <Label className="flex flex-col items-start">
        {editorCopy.message}
        <Input
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          disabled={write.isPending}
        />
      </Label>
      <div className="flex flex-wrap gap-2">
        <CommandButton
          command={editorCopy.save}
          type="submit"
          disabled={write.isPending || stale || (requireChange && !changed)}
        >
          {write.isPending ? editorCopy.saving : editorCopy.save}
        </CommandButton>
        <CommandButton
          command={requireChange ? editorCopy.discard : editorCopy.cancel}
          type="button"
          variant="ghost"
          onClick={cancel}
          disabled={
            write.isPending || (requireChange && !changed && draft === null && !write.isError)
          }
        >
          {requireChange ? editorCopy.discard : editorCopy.cancel}
        </CommandButton>
      </div>
      {write.isPending &&
        write.variables.action === "save" &&
        write.variables.payload.save !== undefined && (
          <SaveProgress save={write.variables.payload.save} />
        )}
      {draft !== null && <SourceEditor label={editorCopy.draft} value={draft} />}
    </form>
  );
};

type ProblemsProps = { readonly problems: readonly FormProblem[] };

/** The problems of a draft in the text editor, each with its field path. */
const Problems = ({ problems }: ProblemsProps) => (
  <ul role="alert" className="space-y-1 text-destructive wrap-anywhere">
    {problems.map((problem, index) => (
      <li key={index}>
        {problem.path.length > 0 ? `${problem.path.join(".")}: ` : ""}
        {problem.message}
      </li>
    ))}
  </ul>
);
