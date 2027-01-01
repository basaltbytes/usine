import { agentLabel } from "@usine/api/computer/agents";
import { sentence } from "@usine/api/computer/sentences";
import { suggestedModels } from "@usine/core/agent/model-catalog";
import { instancePlace } from "@usine/core/computer";
import { EffortSelect } from "~/components/configuration/effort-select";
import { ValueSelect } from "~/components/configuration/value-select";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import type { Places } from "~/hooks/use-places";
import { uniqueSuggestions, useModelCatalog } from "~/lib/configuration/model-catalog";
import { modelSelectCopy } from "~/lib/configuration/strings";
import {
  type BrainChoice,
  changedBrain,
  type Computer,
  computerDetail,
  computerOf,
  onComputer,
  type PlaceChoice,
  runnableAgents,
} from "~/lib/conversations/computers";

/** The value of the instance in the control. A computer's value starts with `computer:`. */
const INSTANCE = "instance";
const valueOf = (place: PlaceChoice) =>
  place._tag === "Instance" ? INSTANCE : `computer:${place.computer}`;

type Choice = {
  readonly value: string;
  readonly label: string;
  /** The second line of the choice. */
  readonly detail?: string;
  readonly disabled?: boolean;
};

type ControlProps = {
  readonly label: string;
  readonly value: string;
  readonly choices: ReadonlyArray<Choice>;
  readonly disabled: boolean;
  readonly choose: (value: string) => void;
};

const Control = ({ label, value, choices, disabled, choose }: ControlProps) => (
  <Select<string>
    value={value}
    disabled={disabled}
    items={choices}
    onValueChange={(next) => {
      if (next !== null) choose(next);
    }}
  >
    <SelectTrigger
      size="sm"
      aria-label={label}
      className="max-w-44 min-w-0 pointer-coarse:data-[size=sm]:h-11 max-sm:data-[size=sm]:h-11"
    >
      <SelectValue />
    </SelectTrigger>
    <SelectContent alignItemWithTrigger={false} align="end" className="w-auto max-w-80">
      {choices.map((choice) => (
        <SelectItem
          key={choice.value}
          value={choice.value}
          label={choice.label}
          disabled={choice.disabled === true}
        >
          <span className="flex min-w-0 flex-col pr-5">
            <span className="truncate">{choice.label}</span>
            {choice.detail !== undefined && choice.detail !== "" && (
              <span className="text-muted-foreground whitespace-normal">{choice.detail}</span>
            )}
          </span>
        </SelectItem>
      ))}
    </SelectContent>
  </Select>
);

type BrainControlsProps = {
  readonly computer: Computer;
  readonly place: Extract<PlaceChoice, { readonly _tag: "Computer" }>;
  readonly disabled: boolean;
  /** Receives what the member changed of the brain. */
  readonly change: (next: BrainChoice) => void;
};

/**
 * The agent of a computer, from its last report, with its model and effort. The report's models come
 * first, then the ones of the catalog. Both the model and the effort can be any other text.
 */
const BrainControls = ({ computer, place, disabled, change }: BrainControlsProps) => {
  const catalog = useModelCatalog();
  const { brain } = place;
  const agents = runnableAgents(computer);
  const models = agents.find(({ harness }) => harness === brain.harness)?.models ?? [];
  return (
    <>
      <Control
        label={sentence("agent")}
        value={brain.harness}
        choices={
          agents.length === 0
            ? [{ value: brain.harness, label: agentLabel(brain.harness) }]
            : agents.map(({ harness }) => ({ value: harness, label: agentLabel(harness) }))
        }
        disabled={disabled}
        choose={(harness) => change({ harness })}
      />
      <ValueSelect
        aria-label={sentence("model")}
        size="compact"
        choices={uniqueSuggestions([...models, ...suggestedModels(catalog, brain.harness)])}
        value={brain.model}
        search={modelSelectCopy.search}
        disabled={disabled}
        onChange={(model) => change({ model })}
      />
      <EffortSelect
        aria-label={sentence("effort")}
        size="compact"
        brain={{ harness: brain.harness, model: brain.model, effort: brain.options.effort }}
        disabled={disabled}
        onChange={(effort) => change({ effort })}
      />
    </>
  );
};

type RunsOnProps = {
  readonly places: Places;
  readonly value: PlaceChoice;
  readonly change: (place: PlaceChoice) => void;
  readonly disabled?: boolean;
};

/**
 * Chooses where a message runs, and with a computer chosen, its agent, model, and effort. It lists
 * the instance and the member's computers, with why one can't run a message. A chosen computer that
 * is no longer in the list stays as a choice that can't run. Renders nothing for a member without a
 * computer, who has no choice.
 */
export const RunsOn = ({ places, value, change, disabled = false }: RunsOnProps) => {
  const { computers, instance } = places;
  const chosen = value._tag === "Computer" ? value : undefined;
  if (computers.length === 0 && chosen === undefined) return null;
  const computer = chosen && computerOf(computers, chosen.computer);
  const move = (target: Computer, next: BrainChoice = {}) => {
    const place = onComputer(target, changedBrain(value, next));
    if (place !== undefined) change(place);
  };
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
      <Control
        label={sentence("runsOn")}
        value={valueOf(value)}
        choices={[
          {
            value: INSTANCE,
            label: sentence("instance"),
            detail: instance.line,
            disabled: !instance.available,
          },
          ...computers.map((entry) => {
            const brain = entry.id === chosen?.computer ? chosen.brain : undefined;
            const { line, available } = computerDetail(entry, brain?.harness);
            return {
              value: `computer:${entry.id}`,
              label: entry.name,
              detail: line,
              disabled: !available,
            };
          }),
          ...(chosen !== undefined && computer === undefined
            ? [
                {
                  value: valueOf(chosen),
                  label: chosen.name,
                  detail: sentence("notConnected"),
                  disabled: true,
                },
              ]
            : []),
        ]}
        disabled={disabled}
        choose={(next) => {
          if (next === valueOf(value)) return;
          if (next === INSTANCE) return change(instancePlace);
          const target = computers.find(({ id }) => `computer:${id}` === next);
          if (target !== undefined) move(target);
        }}
      />
      {chosen !== undefined && computer !== undefined && (
        <BrainControls
          computer={computer}
          place={chosen}
          disabled={disabled}
          change={(next) => move(computer, next)}
        />
      )}
    </div>
  );
};
