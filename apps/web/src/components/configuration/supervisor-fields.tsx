import { useQuery } from "@tanstack/react-query";
import { Effort } from "@usine/core/agent/brain";
import { type ReactNode, useId } from "react";
import { ChoiceSelect } from "~/components/configuration/choice-select";
import { harnessChoices } from "~/components/configuration/harness-choices";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { NativeSelect } from "~/components/ui/native-select";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { supervisorFieldsCopy } from "~/lib/configuration/strings";

/** The supervisor's brain as typed: a harness ID, a model ID, and an effort. */
export type SupervisorDraft = {
  readonly harness: string;
  readonly model: string;
  readonly effort: string;
};

type SupervisorField = keyof SupervisorDraft;

/** A problem of one field of the supervisor's brain. */
export type SupervisorProblem = { readonly field: SupervisorField; readonly message: string };

const FIELDS: ReadonlyArray<SupervisorField> = ["harness", "model", "effort"];

/** Returns the problems of `problems` at `settings.supervisor.harness`, `.model`, or `.effort`. */
export const supervisorProblems = (
  problems: ReadonlyArray<{
    readonly path: ReadonlyArray<string | number>;
    readonly message: string;
  }>,
): ReadonlyArray<SupervisorProblem> =>
  problems.flatMap(({ path, message }) => {
    const field = FIELDS.find((candidate) => candidate === path[2]);
    return path.length === 3 &&
      path[0] === "settings" &&
      path[1] === "supervisor" &&
      field !== undefined
      ? [{ field, message }]
      : [];
  });

type FieldProps = {
  readonly label: string;
  readonly description?: string;
  readonly errors: ReadonlyArray<string>;
  /** Renders the control with the ID that the label and its help name. */
  readonly control: (id: string) => ReactNode;
};

/** A labeled control with its description and its problems under it. */
const Field = ({ label, description, errors, control }: FieldProps) => {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      {control(id)}
      <div id={`${id}-help`} className="space-y-1 text-xs wrap-anywhere">
        {description !== undefined && <p className="text-muted-foreground">{description}</p>}
        {errors.map((error, index) => (
          <p role="alert" key={index} className="text-destructive">
            {error}
          </p>
        ))}
      </div>
    </div>
  );
};

type SupervisorFieldsProps = {
  readonly value: SupervisorDraft;
  readonly onChange: (value: SupervisorDraft) => void;
  readonly problems: ReadonlyArray<SupervisorProblem>;
  readonly disabled?: boolean;
};

/**
 * The supervisor's harness, model, and effort, then why the chosen harness keeps all its own tools,
 * if it does. The harness choices are those that saving `settings.supervisor` admits.
 */
export const SupervisorFields = ({
  value,
  onChange,
  problems,
  disabled,
}: SupervisorFieldsProps) => {
  const { data } = useQuery(capabilitiesQuery());
  const errors = (field: SupervisorField) =>
    problems.filter((problem) => problem.field === field).map(({ message }) => message);
  const change = (field: SupervisorField) => (next: string) =>
    onChange({ ...value, [field]: next });
  const ownTools = data?.harnessDetails.find(({ id }) => id === value.harness)?.ownTools;
  return (
    <>
      <div className="grid min-w-0 gap-x-8 gap-y-5 sm:grid-cols-2">
        <Field
          label={supervisorFieldsCopy.harness}
          description={supervisorFieldsCopy.harnessHint}
          errors={errors("harness")}
          control={(id) => (
            <ChoiceSelect
              id={id}
              value={value.harness}
              choices={harnessChoices(data?.harnessDetails, data?.supervisorHarnesses ?? [])}
              disabled={disabled}
              invalid={errors("harness").length > 0}
              onChange={change("harness")}
            />
          )}
        />
        <Field
          label={supervisorFieldsCopy.model}
          errors={errors("model")}
          control={(id) => (
            <Input
              id={id}
              value={value.model}
              disabled={disabled}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={errors("model").length > 0}
              aria-describedby={`${id}-help`}
              onChange={(event) => change("model")(event.target.value)}
            />
          )}
        />
        <Field
          label={supervisorFieldsCopy.effort}
          errors={errors("effort")}
          control={(id) => (
            <NativeSelect
              id={id}
              className="w-full"
              value={value.effort}
              disabled={disabled}
              aria-invalid={errors("effort").length > 0}
              aria-describedby={`${id}-help`}
              onChange={(event) => change("effort")(event.target.value)}
            >
              {(data?.efforts ?? Effort.literals).map((effort) => (
                <option key={effort} value={effort}>
                  {effort}
                </option>
              ))}
            </NativeSelect>
          )}
        />
      </div>
      {ownTools !== null && ownTools !== undefined && (
        <p className="text-xs text-muted-foreground">
          {supervisorFieldsCopy.ownToolsEffect(ownTools)}
        </p>
      )}
    </>
  );
};
