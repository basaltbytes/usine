import { useCanEditEntity } from "~/features/configuration/hooks/can-edit";
import type { ConfigurationEntityView } from "@usine/api/configuration";
import { useQuery } from "@tanstack/react-query";
import type { ShouldBlockFn } from "@tanstack/react-router";
import type { ConfigurationEntityKey } from "@usine/core/configuration";
import { useState, type ReactNode } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { CommandButton } from "~/components/command-palette/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { entityReferences } from "~/features/configuration/lib/entities";
import { entityQuery, useConfigurationWrite } from "~/features/configuration/queries";
import { editorCopy } from "~/features/configuration/strings";
import { configurationQuery } from "~/lib/configuration/queries";
import { ConfigurationEditorForm, storedBase } from "./form";
import { WriteFailure } from "./failure";
import { ConfigurationHeader } from "~/features/configuration/components/header";
import { FileError } from "~/features/configuration/components/file-error";

const leavesPage: ShouldBlockFn = ({ current, next }) => current.pathname !== next.pathname;

type EntityMode =
  | { readonly _tag: "read" }
  | { readonly _tag: "edit"; readonly initial: ConfigurationEntityView }
  | { readonly _tag: "delete"; readonly initial: ConfigurationEntityView };

type EntityEditorProps = {
  readonly entity: ConfigurationEntityKey;
  readonly heading: ReactNode;
  readonly actions?: ReactNode;
  /**
   * Shows the form at once, with no Edit button, to a member who can edit. `children` then follow
   * the form: give the read view of the entity's values only to a member for whom
   * `useCanEditEntity` returns false.
   */
  readonly direct?: boolean;
  /** Shown under the header, above the form: what the member reads before editing. */
  readonly notice?: ReactNode;
  readonly children?: ReactNode;
};

export const EntityEditor = ({
  entity,
  heading,
  actions,
  direct = false,
  notice,
  children,
}: EntityEditorProps) => {
  const canEdit = useCanEditEntity(entity);
  const current = useQuery(entityQuery(entity));
  const configuration = useQuery(configurationQuery());
  const [mode, setMode] = useState<EntityMode>({ _tag: "read" });
  const [message, setMessage] = useState("");
  const [saved, setSaved] = useState(false);
  /** The count of saves and discards of the `direct` form, each of which starts it again. */
  const [generation, setGeneration] = useState(0);
  const write = useConfigurationWrite();
  const loading = current.isPending && <span role="status">{editorCopy.loading}</span>;
  const failure = current.isError && !write.isSuccess && (
    <ErrorAlert message={current.error.message} />
  );
  if (!canEdit)
    return (
      <>
        <ConfigurationHeader
          heading={heading}
          actions={
            <>
              {actions}
              {loading}
            </>
          }
        />
        {notice}
        {failure}
        {children}
      </>
    );
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <ConfigurationHeader
        heading={heading}
        actions={
          <>
            {actions}
            {!direct && (
              <CommandButton
                command={editorCopy.edit}
                variant="outline"
                disabled={current.data === undefined || current.isError || mode._tag !== "read"}
                onClick={() => {
                  setSaved(false);
                  if (current.data !== undefined) setMode({ _tag: "edit", initial: current.data });
                }}
              >
                {editorCopy.edit}
              </CommandButton>
            )}
            {current.data?.can.deleteConfigurationEntity.allowed === true && (
              <CommandButton
                command={editorCopy.delete}
                variant="ghost"
                disabled={current.data === undefined || current.isError || mode._tag !== "read"}
                onClick={() => {
                  write.reset();
                  if (current.data !== undefined)
                    setMode({ _tag: "delete", initial: current.data });
                }}
              >
                {editorCopy.delete}
              </CommandButton>
            )}
            {loading}
            {saved && <span role="status">{editorCopy.saved}</span>}
            {write.isSuccess && current.isError && <span role="status">{editorCopy.deleted}</span>}
          </>
        }
      />
      {notice}
      {failure}
      {direct && current.data !== undefined && !current.isError && (
        // Hidden, not removed, while the delete confirmation shows: Cancel there keeps the draft.
        <div hidden={mode._tag === "delete"}>
          <ConfigurationEditorForm
            key={generation}
            entity={entity}
            initial={storedBase(current.data)}
            requireChange
            onEdit={() => setSaved(false)}
            onSaved={() => {
              setGeneration((count) => count + 1);
              setSaved(true);
            }}
            cancel={() => setGeneration((count) => count + 1)}
          />
        </div>
      )}
      {mode._tag === "edit" && mode.initial.quarantine !== undefined && (
        <div className="flex flex-col gap-2">
          <FileError error={mode.initial.quarantine} />
          {mode.initial.quarantine.stage !== "plugin" && (
            <p className="text-muted-foreground">{editorCopy.quarantined}</p>
          )}
        </div>
      )}
      {mode._tag === "edit" && (
        <ConfigurationEditorForm
          entity={entity}
          initial={storedBase(mode.initial)}
          dropsDraft={entity.kind === "loop" ? leavesPage : undefined}
          onSaved={() => {
            setMode({ _tag: "read" });
            setSaved(true);
          }}
          cancel={() => setMode({ _tag: "read" })}
        />
      )}
      {mode._tag === "delete" && (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (write.isPending) return;
            write.mutate(
              {
                action: "delete",
                key: entity,
                payload: { expected: mode.initial.number, message },
              },
              { onSuccess: () => setMode({ _tag: "read" }) },
            );
          }}
        >
          <h2 className="text-md font-semibold">{editorCopy.deleteWarning(entity.identifier)}</h2>
          {configuration.data !== undefined && (
            <p className="wrap-anywhere">
              {editorCopy.references(entityReferences(entity, configuration.data))}
            </p>
          )}
          <Label className="flex flex-col items-start">
            {editorCopy.message}
            <Input value={message} onChange={(event) => setMessage(event.target.value)} />
          </Label>
          {write.isError && <WriteFailure error={write.error} />}
          <div className="flex gap-2">
            <CommandButton
              command={editorCopy.confirmDelete}
              type="submit"
              variant="destructive"
              disabled={write.isPending || configuration.data === undefined}
            >
              {write.isPending ? editorCopy.saving : editorCopy.confirmDelete}
            </CommandButton>
            <CommandButton
              command={editorCopy.cancel}
              type="button"
              variant="ghost"
              disabled={write.isPending}
              onClick={() => setMode({ _tag: "read" })}
            >
              {editorCopy.cancel}
            </CommandButton>
          </div>
        </form>
      )}
      {(direct || mode._tag === "read") && children}
    </div>
  );
};
