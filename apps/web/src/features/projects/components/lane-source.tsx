import { backlogLane } from "@usine/config/board";
import { canonicalLabelName, type GitHubLabelName } from "@usine/core/label";
import { useId } from "react";
import { Label } from "~/components/ui/label";
import {
  NativeSelect,
  NativeSelectOptGroup,
  NativeSelectOption,
} from "~/components/ui/native-select";
import type { LabelSlot, StandardLaneDraft } from "~/features/projects/lib/lanes";
import { laneSetupCopy as copy } from "~/features/projects/strings";

// A select's value for `None`; a GitHub label name can't be empty.
const NONE = "";

type SlotSelectProps = {
  readonly lane: string;
  readonly slot: LabelSlot;
  readonly slots: number;
  readonly catalog: ReadonlyArray<GitHubLabelName>;
  readonly onChange: (source: GitHubLabelName | null) => void;
};

const SlotSelect = ({ lane, slot, slots, catalog, onChange }: SlotSelectProps) => {
  const id = useId();
  const missing = !catalog.some(
    (label) => canonicalLabelName(label) === canonicalLabelName(slot.standard),
  );
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{copy.sourceLabel(lane, slot.standard, slots)}</Label>
      <NativeSelect
        id={id}
        className="w-full max-w-sm"
        value={slot.source ?? NONE}
        onChange={(event) =>
          onChange(
            [slot.standard, ...catalog].find((label) => label === event.target.value) ?? null,
          )
        }
      >
        {missing && (
          <NativeSelectOption value={slot.standard}>
            {copy.create(slot.standard)}
          </NativeSelectOption>
        )}
        {catalog.length > 0 && (
          <NativeSelectOptGroup label={copy.existing}>
            {catalog.map((label) => (
              <NativeSelectOption key={label} value={label}>
                {label}
              </NativeSelectOption>
            ))}
          </NativeSelectOptGroup>
        )}
        <NativeSelectOption value={NONE}>{copy.none}</NativeSelectOption>
      </NativeSelect>
    </div>
  );
};

type LaneSourceFieldsProps = {
  readonly entry: StandardLaneDraft;
  /** The label names of the project's repositories, sorted and without repeats. */
  readonly catalog: ReadonlyArray<GitHubLabelName>;
  readonly onChange: (entry: StandardLaneDraft) => void;
};

/** One lane of the standard map: its state source, or a label choice for each standard label. */
export const LaneSourceFields = ({ entry, catalog, onChange }: LaneSourceFieldsProps) => (
  <li className="flex flex-col gap-2 border-b pb-4 last:border-b-0">
    <h2 className="text-md font-semibold">{entry.lane.name}</h2>
    {entry.slots.length === 0 ? (
      <p className="text-sm text-muted-foreground">
        {entry.lane === backlogLane ? copy.backlogSource : copy.doneSource}
      </p>
    ) : (
      entry.slots.map((slot, index) => (
        <SlotSelect
          key={slot.standard}
          lane={entry.lane.name}
          slot={slot}
          slots={entry.slots.length}
          catalog={catalog}
          onChange={(source) =>
            onChange({
              ...entry,
              slots: entry.slots.map((current, position) =>
                position === index ? { ...current, source } : current,
              ),
            })
          }
        />
      ))
    )}
  </li>
);
