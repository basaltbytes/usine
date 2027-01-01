import { GitHubLabelName } from "@usine/core/label";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { DotsSixVerticalIcon, ArrowUpIcon, ArrowDownIcon, XIcon } from "@phosphor-icons/react";
import { LaneItemState } from "@usine/core/project";
import type { RepositoryLabel } from "@usine/core/label";
import { Option } from "effect";
import { ValueSelect } from "~/components/configuration/value-select";
import { LabelBadge, LabelDot } from "~/components/label-badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Label } from "~/components/ui/label";
import { type FormFieldsProps, arrayValue } from "~/features/configuration/lib/forms";
import { sameLabel } from "~/features/configuration/lib/flow/graph";
import { objectValue } from "~/lib/configuration/json";
import { formCopy } from "~/features/configuration/strings";
import { FormField } from "./fields";

type LaneFieldsProps = FormFieldsProps & {
  readonly id: number;
  readonly index: number;
  readonly count: number;
  readonly labels: readonly RepositoryLabel[];
  readonly remove: () => void;
  readonly move: (delta: number) => void;
};
export const LaneFields = ({
  id,
  index,
  count,
  labels,
  remove,
  move,
  ...fields
}: LaneFieldsProps) => {
  const { setNodeRef, setActivatorNodeRef, transform, transition, attributes, listeners } =
    useSortable({ id });
  const sources = arrayValue(fields.value.sources).map(objectValue);
  const toggle = (kind: "label" | "state", name: string, checked: boolean) =>
    fields.onChange({
      ...fields.value,
      sources: checked
        ? [...sources, { [kind]: name }]
        : sources.filter((source) => source[kind] !== name),
    });
  const chosen = sources.flatMap((source) => ("label" in source ? [String(source.label)] : []));
  const labelOf = (name: string) => labels.find((label) => sameLabel(label.name, name));
  return (
    <div
      ref={setNodeRef}
      /* oxlint-disable shadcn/no-inline-styles -- dnd-kit computes the drag offset and transition. */
      style={{
        transform: CSS.Transform.toString(transform),
        transition: transition,
      }}
      /* oxlint-enable shadcn/no-inline-styles */
      className="min-w-0 space-y-4 border-b py-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          type="button"
          variant="ghost"
          className="touch-none"
          aria-label={`${formCopy.reorder} ${index + 1}`}
        >
          <DotsSixVerticalIcon />
        </Button>
        <span className="text-xs text-muted-foreground tabular-nums">{index + 1}</span>
        <Button
          type="button"
          variant="ghost"
          aria-label={`${formCopy.moveUp} ${index + 1}`}
          disabled={index === 0}
          onClick={() => move(-1)}
        >
          <ArrowUpIcon />
        </Button>
        <Button
          type="button"
          variant="ghost"
          aria-label={`${formCopy.moveDown} ${index + 1}`}
          disabled={index === count - 1}
          onClick={() => move(1)}
        >
          <ArrowDownIcon />
        </Button>
        <Button type="button" variant="ghost" className="ml-auto" onClick={remove}>
          {formCopy.removeLane}
        </Button>
      </div>
      <FormField {...fields} path="name" label={formCopy.laneName} />
      <fieldset className="min-w-0">
        <legend className="mb-2 font-medium">{formCopy.labels}</legend>
        <div className="flex flex-wrap items-center gap-1.5">
          {chosen.map((name) => {
            const label = labelOf(name);
            return (
              <span key={name} className="inline-flex max-w-full min-w-0 items-center">
                <LabelBadge
                  quiet
                  name={name}
                  label={
                    label && {
                      name: GitHubLabelName.make(label.name),
                      color: label.color,
                      description: Option.getOrNull(label.description),
                    }
                  }
                  className="min-w-0 shrink"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  tone="muted"
                  aria-label={formCopy.removeLabel(name)}
                  onClick={() => toggle("label", name, false)}
                >
                  <XIcon />
                </Button>
              </span>
            );
          })}
          {/* Alone, the icon of the button starts where a label would. */}
          <span className={chosen.length === 0 ? "-ml-2" : undefined}>
            <ValueSelect
              size="add"
              aria-label={formCopy.addLabel}
              search={formCopy.searchLabels}
              value=""
              choices={labels
                .filter(({ name }) => !chosen.some((label) => sameLabel(label, name)))
                .map(({ name, color }) => ({
                  id: name,
                  label: name,
                  leading: <LabelDot color={color} />,
                }))}
              onChange={(name) => {
                if (!chosen.some((label) => sameLabel(label, name))) toggle("label", name, true);
              }}
            />
          </span>
        </div>
      </fieldset>
      <fieldset>
        <legend className="mb-2 font-medium">{formCopy.states}</legend>
        <div className="flex flex-wrap gap-3">
          {LaneItemState.literals.map((state) => (
            <Label key={state}>
              <Checkbox
                checked={sources.some((source) => source.state === state)}
                onCheckedChange={(checked) => toggle("state", state, checked === true)}
              />
              {state}
            </Label>
          ))}
        </div>
      </fieldset>
      {fields.problems
        .filter((problem) => problem.path[0] === "sources")
        .map((problem, index) => (
          <p key={index} role="alert" className="text-destructive">
            {problem.message}
          </p>
        ))}
    </div>
  );
};
