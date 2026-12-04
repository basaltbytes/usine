import { useCan } from "~/lib/permissions";
import type { ConfigurationEntityView } from "@usine/orchestrator/operator/http";
import { useQuery } from "@tanstack/react-query";
import type { ConfigurationEntityKey } from "@usine/config/configuration";
import { useState, type ReactNode } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { CommandButton } from "~/components/command-palette/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { entityReferences } from "~/features/configuration/lib/entities";
import { entityQuery, useConfigurationWrite } from "~/features/configuration/queries";
import { editorCopy } from "~/features/configuration/strings";
import { configurationQuery } from "~/lib/configuration/queries";
import { ConfigurationEditorForm } from "./form";
import { WriteFailure } from "./failure";
import { ConfigurationHeader } from "~/features/configuration/components/header";
import { FileError } from "~/features/configuration/components/file-error";

type EntityMode =
  | { readonly _tag: "read" }
  | { readonly _tag: "edit"; readonly initial: ConfigurationEntityView }
  | { readonly _tag: "delete"; readonly initial: ConfigurationEntityView };

type EntityEditorProps = {
  readonly entity: ConfigurationEntityKey;
  readonly heading: ReactNode;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
};

export const EntityEditor = ({ entity, heading, actions, children }: EntityEditorProps) => {
  const canEdit = useCan(
    entity.kind === "loop" || entity.kind === "project" ? "maintain" : "admin",
    entity.kind === "project"
      ? entity.identifier
      : entity.kind === "loop"
        ? entity.identifier.split("/")[0]
        : undefined,
  );
  const admin = useCan("admin");
  const current = useQuery(entityQuery(entity));
  const configuration = useQuery(configurationQuery());
  const [mode, setMode] = useState<EntityMode>({ _tag: "read" });
  const [message, setMessage] = useState("");
  const [saved, setSaved] = useState(false);
  const write = useConfigurationWrite();
  if (!canEdit)
    return (
      <>
        <ConfigurationHeader heading={heading} actions={actions} />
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
            {(admin || entity.kind !== "project") && (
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
            {current.isPending && <span role="status">{editorCopy.loading}</span>}
            {saved && <span role="status">{editorCopy.saved}</span>}
            {write.isSuccess && current.isError && <span role="status">{editorCopy.deleted}</span>}
          </>
        }
      />
      {current.isError && !write.isSuccess && <ErrorAlert message={current.error.message} />}
      {mode._tag === "edit" && mode.initial.quarantine !== undefined && (
        <div className="flex flex-col gap-2">
          <FileError error={mode.initial.quarantine} />
          <p className="text-muted-foreground">{editorCopy.quarantined}</p>
        </div>
      )}
      {mode._tag === "edit" && (
        <ConfigurationEditorForm
          entity={entity}
          initial={mode.initial}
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
      {mode._tag === "read" && children}
    </div>
  );
};
