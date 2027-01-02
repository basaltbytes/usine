import { useInstanceCan } from "~/lib/permissions";
import { overviewQuery, projectId } from "~/lib/overview";
import { ProjectId } from "@usine/core/project";
import { NativeSelect } from "~/components/ui/native-select";
import { projectCopy } from "~/features/configuration/strings";
import { RepositoryPicker } from "~/features/configuration/components/forms/repository-picker";
import { useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ConfigurationEntityId, type ConfigurationEntityKind } from "@usine/core/configuration";
import { isApiError } from "@usine/api/errors";
import { Option, Schema } from "effect";
import { createContext, useContext, useId, useState } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { CommandButton } from "~/components/command-palette/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { entityHref, entityKey } from "~/features/configuration/lib/entities";
import {
  entityDraftQuery,
  entityQuery,
  entityTemplateQuery,
  configurationHeadQuery,
} from "~/features/configuration/queries";
import { editorCopy } from "~/features/configuration/strings";
import { membersQuery } from "~/lib/members/queries";
import { configurationQuery } from "~/lib/configuration/queries";
import { rejectionMessage } from "~/lib/api";
import { ConfigurationEditorForm, type EditorBase } from "./form";

type CreationFormProps = {
  readonly kind: ConfigurationEntityKind;
  readonly initialMember?: string | undefined;
  /** Starts a role binding with this project as its scope, and a loop in this project. */
  readonly project?: string | undefined;
  /** False on a page whose title already says what the form creates: the form has no heading. */
  readonly titled?: boolean;
  readonly cancel: () => void;
  readonly onSaved?: () => void;
};

const reveal = (form: HTMLElement | null) =>
  form?.scrollIntoView({ block: "nearest", behavior: "instant" });

/** Scrolls into view when it opens, because its page can be scrolled down. */
export const CreationForm = ({
  kind,
  initialMember,
  project: initialProject,
  titled = true,
  cancel,
  onSaved,
}: CreationFormProps) => {
  const members = useQuery({ ...membersQuery(), enabled: kind === "binding" });
  const selectedMember = members.data?.find(({ login }) => login === initialMember);
  const creatable = useCreatableProjects("loop");
  const [project, setProject] = useState(initialProject ?? "");
  const [name, setName] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const client = useQueryClient();
  const navigate = useNavigate();
  const headingId = useId();
  const current = useQuery(configurationHeadQuery());
  const configuration = useQuery(configurationQuery());
  // Until a name is chosen, the queries wait under a key that no request reads.
  const key = entityKey(kind, editing ?? "new");
  const template = useQuery({ ...entityTemplateQuery(key), enabled: editing !== null });
  // A role binding starts with the member and the project that the page chose.
  let binding: Schema.JsonObject = {};
  if (selectedMember !== undefined) binding = { ...binding, member: selectedMember.id };
  if (initialProject !== undefined)
    binding = { ...binding, scope: { _tag: "Project", project: initialProject } };
  const merged =
    kind === "binding" &&
    template.data !== undefined &&
    template.data.value !== null &&
    Object.keys(binding).length > 0
      ? { ...template.data.value, ...binding }
      : null;
  // The template's text lacks the chosen fields, so the server writes the text of the merged value.
  const formatted = useQuery({
    ...entityDraftQuery(key, { value: merged ?? {} }),
    enabled: merged !== null,
  });
  const failure = template.error ?? formatted.error;
  const base: EditorBase | undefined =
    current.data === undefined || template.data === undefined
      ? undefined
      : merged === null
        ? { number: current.data.number, text: template.data.text, value: template.data.value }
        : formatted.data === undefined
          ? undefined
          : { number: current.data.number, text: formatted.data.text, value: merged };
  return (
    <section
      ref={reveal}
      aria-labelledby={titled ? headingId : undefined}
      aria-label={titled ? undefined : editorCopy.create(kind)}
      className="flex min-w-0 flex-col gap-4 border-b pb-6 last:border-b-0 last:pb-0"
    >
      {titled && (
        <header className="flex flex-col gap-1">
          <h2 id={headingId} className="text-md font-semibold">
            {editorCopy.create(kind)}
          </h2>
          {kind === "loop" && <p className="text-muted-foreground">{editorCopy.paused}</p>}
        </header>
      )}
      {editing === null ? (
        <form
          className="flex max-w-3xl flex-col items-start gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const identifier: Option.Option<ProjectId | ConfigurationEntityId> =
              kind === "project"
                ? Schema.decodeOption(ProjectId)(name.trim())
                : Schema.decodeOption(ConfigurationEntityId)(
                    kind === "loop" ? `${project}/${name.trim()}` : name.trim(),
                  );
            if (Option.isNone(identifier)) {
              if (kind === "project") setError(projectCopy.invalidId);
              return;
            }
            setChecking(true);
            setError(null);
            void client
              // A free name answers with an error, which a retry would only delay.
              .fetchQuery({ ...entityQuery(entityKey(kind, identifier.value)), retry: false })
              .then(
                () => setError(editorCopy.alreadyExists),
                (cause: unknown) => {
                  if (isApiError(cause, "configuration.not_found")) setEditing(identifier.value);
                  else setError(rejectionMessage(cause));
                },
              )
              .finally(() => setChecking(false));
          }}
        >
          {kind === "loop" && initialProject === undefined && (
            <Label className="flex w-full flex-col items-start">
              {projectCopy.project}
              <NativeSelect
                className="w-full"
                value={project}
                required
                disabled={checking}
                onChange={(event) => setProject(event.target.value)}
              >
                <option value="">{projectCopy.chooseProject}</option>
                {configuration.data?.projects
                  .filter(({ id }) => creatable.has(id))
                  .map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
              </NativeSelect>
            </Label>
          )}
          {kind === "repository" ? (
            <RepositoryPicker value={name} onChange={setName} disabled={checking} />
          ) : (
            <Label className="flex w-full flex-col items-start">
              {kind === "project" ? projectCopy.id : editorCopy.name}
              <Input
                required
                disabled={checking || (kind === "loop" && project === "")}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </Label>
          )}
          {error !== null && <ErrorAlert message={error} />}
          {current.isError && <ErrorAlert message={current.error.message} />}
          <div className="flex gap-2">
            <CommandButton
              command={editorCopy.continue}
              type="submit"
              disabled={
                checking ||
                current.data === undefined ||
                name.trim() === "" ||
                (kind === "loop" && project === "")
              }
            >
              {checking ? editorCopy.loading : editorCopy.continue}
            </CommandButton>
            <CommandButton
              command={editorCopy.cancel}
              type="button"
              variant="ghost"
              onClick={cancel}
            >
              {editorCopy.cancel}
            </CommandButton>
          </div>
        </form>
      ) : (
        <>
          {failure !== null && <ErrorAlert message={failure.message} />}
          {base !== undefined && (
            <ConfigurationEditorForm
              entity={entityKey(kind, editing)}
              initial={base}
              cancel={cancel}
              onSaved={
                onSaved ??
                (() => {
                  // The saved entity's project is in the configuration that the save changed.
                  void client
                    .fetchQuery({ ...configurationQuery(), staleTime: 0 })
                    .then((saved) => navigate({ to: entityHref(entityKey(kind, editing), saved) }));
                })
              }
            />
          )}
        </>
      )}
    </section>
  );
};

/** Returns the IDs of the projects in which the member may create a `kind` now. */
const useCreatableProjects = (kind: "loop" | "label"): ReadonlySet<string> =>
  new Set(
    useQuery({
      ...overviewQuery(),
      select: (overview) =>
        overview.projects.flatMap((project) =>
          project.can.createEntity[kind].allowed ? [projectId(project)] : [],
        ),
    }).data ?? [],
  );

type Creation = {
  readonly kind: ConfigurationEntityKind;
  readonly creating: boolean;
  readonly start: () => void;
};

export const CreationContext = createContext<Creation | null>(null);

type NewEntityButtonProps = { readonly className?: string };

/** Renders the button that opens the creation form of the page's `CreationContext`. */
export const NewEntityButton = ({ className }: NewEntityButtonProps) => {
  const creation = useContext(CreationContext);
  const can = useInstanceCan();
  const kind = creation?.kind ?? "loop";
  const projects = useCreatableProjects(kind === "label" ? "label" : "loop");
  if (creation === null) return null;
  // A loop or a label can be created in a project that the member maintains.
  const allowed =
    can.createEntity[kind].allowed || ((kind === "loop" || kind === "label") && projects.size > 0);
  if (!allowed) return null;
  const label = editorCopy.create(creation.kind);
  return (
    <CommandButton
      command={label}
      className={className}
      disabled={creation.creating}
      onClick={creation.start}
    >
      {label}
    </CommandButton>
  );
};
