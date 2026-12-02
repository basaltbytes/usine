import { useQuery } from "@tanstack/react-query";
import { Effort } from "@usine/core/agent/brain";
import { type Ref, useId } from "react";
import { ChoiceSelect } from "~/components/configuration/choice-select";
import { harnessChoices } from "~/components/configuration/harness-choices";
import { InfoHint } from "~/components/info-hint";
import { LabeledField } from "~/components/configuration/labeled-field";
import { Input } from "~/components/ui/input";
import { NativeSelect } from "~/components/ui/native-select";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { configurationQuery } from "~/lib/configuration/queries";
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

type SupervisorFieldsProps = {
  readonly value: SupervisorDraft;
  readonly onChange: (value: SupervisorDraft) => void;
  readonly problems: ReadonlyArray<SupervisorProblem>;
  readonly disabled?: boolean;
  /**
   * `row` puts the three fields on one line under a heading that names the supervisor, with short
   * labels and the harness's description in a tooltip. `grid`, the default, is the settings form's
   * two columns, with full labels and the descriptions on screen.
   */
  readonly layout?: "grid" | "row";
  /** Receives the harness choice's trigger. */
  readonly harnessRef?: Ref<HTMLButtonElement> | undefined;
};

/**
 * The supervisor's harness, model, and effort, and why the chosen harness keeps all its own tools,
 * if it does, for the place where the instance runs the supervisor. The harness choices are those
 * that saving `settings.supervisor` admits.
 */
export const SupervisorFields = ({
  value,
  onChange,
  problems,
  disabled,
  layout = "grid",
  harnessRef,
}: SupervisorFieldsProps) => {
  const { data } = useQuery(capabilitiesQuery());
  const placement = useQuery(configurationQuery()).data?.settings.supervisorPlacement;
  const ownToolsShort =
    placement === undefined ? null : supervisorFieldsCopy.ownToolsShort[placement];
  const ownToolsEffect =
    placement === undefined ? null : supervisorFieldsCopy.ownToolsEffect[placement];
  const ids = { harness: useId(), model: useId(), effort: useId() };
  const errors = (field: SupervisorField) =>
    problems.filter((problem) => problem.field === field).map(({ message }) => message);
  const change = (field: SupervisorField) => (next: string) =>
    onChange({ ...value, [field]: next });
  const ownTools = data?.harnessDetails.find(({ id }) => id === value.harness)?.ownTools ?? null;
  const row = layout === "row";
  const labels = row ? supervisorFieldsCopy.short : supervisorFieldsCopy;
  return (
    <>
      <div
        className={
          row
            ? "grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1.3fr)_minmax(0,1.3fr)_minmax(0,0.9fr)]"
            : "grid min-w-0 gap-x-8 gap-y-5 sm:grid-cols-2"
        }
      >
        <LabeledField
          id={ids.harness}
          label={labels.harness}
          description={
            row || placement === undefined ? undefined : supervisorFieldsCopy.harnessHint[placement]
          }
          hint={
            row && placement !== undefined ? (
              <InfoHint label={supervisorFieldsCopy.aboutHarness}>
                <p>{supervisorFieldsCopy.harnessShortHint[placement]}</p>
                {ownTools !== null && ownToolsShort !== null && <p>{ownToolsShort}</p>}
              </InfoHint>
            ) : undefined
          }
          errors={errors("harness")}
        >
          <ChoiceSelect
            id={ids.harness}
            value={value.harness}
            choices={harnessChoices(data?.harnessDetails, data?.supervisorHarnesses ?? [])}
            disabled={disabled}
            invalid={errors("harness").length > 0}
            onChange={change("harness")}
            triggerRef={harnessRef}
          />
        </LabeledField>
        <LabeledField id={ids.model} label={labels.model} errors={errors("model")}>
          <Input
            id={ids.model}
            value={value.model}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={errors("model").length > 0}
            aria-describedby={`${ids.model}-help`}
            onChange={(event) => change("model")(event.target.value)}
          />
        </LabeledField>
        <LabeledField id={ids.effort} label={labels.effort} errors={errors("effort")}>
          <NativeSelect
            id={ids.effort}
            className="w-full"
            value={value.effort}
            disabled={disabled}
            aria-invalid={errors("effort").length > 0}
            aria-describedby={`${ids.effort}-help`}
            onChange={(event) => change("effort")(event.target.value)}
          >
            {(data?.efforts ?? Effort.literals).map((effort) => (
              <option key={effort} value={effort}>
                {effort}
              </option>
            ))}
          </NativeSelect>
        </LabeledField>
      </div>
      {!row && ownTools !== null && ownToolsEffect !== null && (
        <p className="text-xs text-muted-foreground">{ownToolsEffect(ownTools)}</p>
      )}
    </>
  );
};
