import { useState } from "react";
import type {
  ConfigurationEntityKey,
  ConfigurationRevisionNumber,
} from "@usine/config/configuration";
import {
  ConfigurationInvalidRefusal,
  StaleRevisionRefusal,
} from "@usine/orchestrator/operator/http";
import { Result, Schema } from "effect";
import { CommandButton } from "~/components/command-palette/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { EntityFields } from "~/features/configuration/components/forms/entity";
import {
  formText,
  hasForm,
  readForm,
  validateForm,
  type FormProblem,
} from "~/features/configuration/lib/forms";
import { newConfigurationSaveId, useConfigurationWrite } from "~/features/configuration/queries";
import { editorCopy, formCopy } from "~/features/configuration/strings";
import { Conflict } from "./conflict";
import { WriteFailure } from "./failure";
import { SaveProgress } from "./save-progress";
import { SourceEditor } from "./source";

type Draft =
  | { readonly mode: "text"; readonly text: string }
  | { readonly mode: "form"; readonly value: Schema.JsonObject };
const initialDraft = (entity: ConfigurationEntityKey, text: string): Draft => {
  if (hasForm(entity)) {
    const parsed = readForm(entity, text);
    if (Result.isSuccess(parsed)) return { mode: "form", value: parsed.success };
  }
  return { mode: "text", text };
};
type ConfigurationEditorFormProps = {
  readonly entity: ConfigurationEntityKey;
  readonly initial: { readonly text: string; readonly number: ConfigurationRevisionNumber };
  readonly initialValue?: Schema.JsonObject | undefined;
  /**
   * For a form that stays on its page: Save needs a change to the draft, and the second button is
   * Discard changes, which needs one too.
   */
  readonly requireChange?: boolean;
  /** Called at each change to the draft. */
  readonly onEdit?: () => void;
  readonly onSaved: () => void;
  readonly cancel: () => void;
};

export const ConfigurationEditorForm = ({
  entity,
  initial,
  initialValue,
  requireChange = false,
  onEdit,
  onSaved,
  cancel,
}: ConfigurationEditorFormProps) => {
  const [base, setBase] = useState(initial);
  const [editor, setEditor] = useState<Draft>(() =>
    initialValue === undefined
      ? initialDraft(entity, initial.text)
      : { mode: "form", value: initialValue },
  );
  const text = editor.mode === "text" ? editor.text : formText(entity, editor.value);
  /** The text of the draft as it was loaded, which `text` is compared with to find a change. */
  const [loaded, setLoaded] = useState(text);
  const [draft, setDraft] = useState<string | null>(null);
  const [problems, setProblems] = useState<readonly FormProblem[]>([]);
  const [message, setMessage] = useState("");
  const write = useConfigurationWrite();
  const changeDraft = (next: Draft) => {
    setEditor(next);
    setProblems([]);
    if (Schema.is(ConfigurationInvalidRefusal)(write.error)) write.reset();
    onEdit?.();
  };
  const stale = Schema.is(StaleRevisionRefusal)(write.error);
  const changed = text !== loaded;
  const serverProblems = Schema.is(ConfigurationInvalidRefusal)(write.error)
    ? write.error.problems.filter((problem) => problem.entity.key === entity.key)
    : [];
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
        if (editor.mode === "form") {
          const validated = validateForm(entity, editor.value);
          if (Result.isFailure(validated)) {
            setProblems(
              validated.failure.details ?? [{ path: [], message: validated.failure.message }],
            );
            return;
          }
        }
        setProblems([]);
        const save = newConfigurationSaveId();
        const payload =
          editor.mode === "text"
            ? { text, expected: base.number, message, save }
            : { value: editor.value, expected: base.number, message, save };
        write.mutate({ action: "save", key: entity, payload }, { onSuccess: onSaved });
      }}
    >
      {hasForm(entity) && (
        <CommandButton
          command={editor.mode === "form" ? formCopy.text : formCopy.form}
          type="button"
          variant="ghost"
          className="self-start"
          disabled={write.isPending}
          onClick={() => {
            if (editor.mode === "form") {
              changeDraft({ mode: "text", text });
              setProblems([]);
              return;
            }
            const parsed = readForm(entity, editor.text);
            if (Result.isFailure(parsed)) {
              setProblems(
                parsed.failure.details ?? [{ path: [], message: parsed.failure.message }],
              );
              return;
            }
            setProblems([]);
            changeDraft({ mode: "form", value: parsed.success });
          }}
        >
          {editor.mode === "form" ? formCopy.text : formCopy.form}
        </CommandButton>
      )}
      <fieldset disabled={write.isPending} className="min-w-0">
        {editor.mode === "text" ? (
          <SourceEditor
            value={editor.text}
            onChange={(text) => changeDraft({ mode: "text", text })}
            disabled={write.isPending}
          />
        ) : (
          <EntityFields
            key={base.number}
            entity={entity}
            value={editor.value}
            onChange={(value) => changeDraft({ mode: "form", value })}
            problems={[...problems, ...serverProblems]}
          />
        )}
      </fieldset>
      {problems.length > 0 && (
        <ul role="alert" className="space-y-1 text-destructive wrap-anywhere">
          {problems.map((problem, index) => (
            <li key={index}>
              {problem.path.join(".")}: {problem.message}
            </li>
          ))}
        </ul>
      )}
      {write.isError &&
        (Schema.is(StaleRevisionRefusal)(write.error) ? (
          <Conflict
            entity={entity}
            before={base.text}
            number={write.error.current}
            reload={(current) => {
              const next = initialDraft(entity, current.text);
              setDraft(text);
              setEditor(next);
              setLoaded(next.mode === "text" ? next.text : formText(entity, next.value));
              setBase(current);
              setProblems([]);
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
