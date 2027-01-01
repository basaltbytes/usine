import { useQuery } from "@tanstack/react-query";
import {
  type BrainDraft,
  type EffortMode,
  suggestedModels,
  withHarness,
} from "@usine/core/agent/model-catalog";
import { type Ref, useId } from "react";
import { ChoiceSelect } from "~/components/configuration/choice-select";
import { EffortSelect } from "~/components/configuration/effort-select";
import { harnessChoices } from "~/components/configuration/harness-choices";
import { InfoHint } from "~/components/info-hint";
import { LabeledField } from "~/components/configuration/labeled-field";
import { SuggestedInput } from "~/components/configuration/suggested-input";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { useModelCatalog, useSettledCatalog } from "~/lib/configuration/model-catalog";
import { configurationQuery } from "~/lib/configuration/queries";
import { supervisorFieldsCopy } from "~/lib/configuration/strings";

/** The supervisor's brain as typed: a harness ID, a model ID, and an effort. */
export type SupervisorDraft = BrainDraft;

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
  /** Receives the new brain, and `explicit` when the member set its effort. */
  readonly onChange: (value: SupervisorDraft, effort?: EffortMode) => void;
  readonly problems: ReadonlyArray<SupervisorProblem>;
  readonly disabled?: boolean;
  /**
   * `row` puts the three fields on one line under a heading that names the supervisor, with short
   * labels and the harness's description in a tooltip. `grid`, the default, is the settings form's
   * two columns, with full labels and the descriptions on screen.
   */
  readonly layout?: "grid" | "row";
  /** Receives the harness choice's trigger once the read of the model catalog ends. */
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
  const catalog = useModelCatalog();
  const loadingCatalog = useSettledCatalog() === undefined;
  const placement = useQuery(configurationQuery()).data?.settings.supervisorPlacement;
  const ownToolsShort =
    placement === undefined ? null : supervisorFieldsCopy.ownToolsShort[placement];
  const ownToolsEffect =
    placement === undefined ? null : supervisorFieldsCopy.ownToolsEffect[placement];
  const ids = { harness: useId(), model: useId(), effort: useId() };
  const errors = (field: SupervisorField) =>
    problems.filter((problem) => problem.field === field).map(({ message }) => message);
  const change = (field: SupervisorField) => (next: string) =>
    onChange({ ...value, [field]: next }, field === "effort" ? "explicit" : undefined);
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
            // Base UI enables a mounted trigger only after its ref is set, too late for the focus.
            key={loadingCatalog ? "loading" : "loaded"}
            id={ids.harness}
            value={value.harness}
            choices={harnessChoices(data?.harnessDetails, data?.supervisorHarnesses ?? [])}
            // The catalog decides whether the model stays.
            disabled={disabled === true || loadingCatalog}
            invalid={errors("harness").length > 0}
            onChange={(harness) => onChange(withHarness(catalog, value, harness))}
            triggerRef={loadingCatalog ? undefined : harnessRef}
          />
        </LabeledField>
        <LabeledField id={ids.model} label={labels.model} errors={errors("model")}>
          <SuggestedInput
            id={ids.model}
            suggestions={suggestedModels(catalog, value.harness)}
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
          <EffortSelect
            id={ids.effort}
            brain={value}
            disabled={disabled}
            aria-invalid={errors("effort").length > 0}
            aria-describedby={`${ids.effort}-help`}
            onChange={change("effort")}
          />
        </LabeledField>
      </div>
      {!row && ownTools !== null && ownToolsEffect !== null && (
        <p className="text-xs text-muted-foreground">{ownToolsEffect(ownTools)}</p>
      )}
    </>
  );
};
