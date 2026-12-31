import { PlusIcon, XIcon } from "@phosphor-icons/react";
import { LabelBadge } from "~/components/label-badge";
import { TextTooltip } from "~/components/text-tooltip";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import type { GitHubLabelName } from "@usine/core/label";
import { includesLabel } from "~/features/configuration/lib/flow/graph";
import type { LabelChange, Labels } from "~/features/configuration/lib/flow/model";
import { labelChoices } from "~/features/configuration/lib/flow/edits";
import { flowCopy } from "~/features/configuration/strings";
import { cn } from "~/lib/utils";
import { useFlow } from "./context";

type FlowLabelChipProps = { readonly name: string; readonly className?: string };

/** A label in its GitHub color, as the label row has it. */
const FlowLabelChip = ({ name, className }: FlowLabelChipProps) => {
  const { labels } = useFlow();
  return (
    <LabelBadge
      name={name}
      label={labels.find((label) => includesLabel([label.name], name))}
      className={cn(className)}
    />
  );
};

type LabelListProps = {
  readonly labels: Labels;
  /** The labels the menu offers. */
  readonly choices: Labels;
  /** The name of the button that opens the menu. */
  readonly choose: string;
  /** Returns the name of the button that takes `label` out of the list. */
  readonly stop: (label: string) => string;
  /** Whether a label can be taken out; the last start label of a loop without `if` can't. */
  readonly removable?: boolean;
  /** The labels of the list that can't be taken out, because an effect of the loop has them. */
  readonly fixed?: Labels;
  /** Called with `true` to add `label` to the list, and `false` to take it out. */
  readonly onChange: (label: GitHubLabelName, present: boolean) => void;
};

/** A list of labels, each with a button that takes it out, and a menu that adds one. */
export const LabelList = ({
  labels,
  choices,
  choose,
  stop,
  removable = true,
  fixed = [],
  onChange,
}: LabelListProps) => {
  const { editable } = useFlow();
  if (!editable && labels.length === 0)
    return <span className="text-xs text-muted-foreground">{flowCopy.none}</span>;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1">
      {labels.map((name) => (
        <span key={name} className="inline-flex max-w-full min-w-0 items-center">
          <FlowLabelChip name={name} className="min-w-0" />
          {editable && removable && !includesLabel(fixed, name) && (
            <Button
              variant="ghost"
              size="icon-xs"
              tone="muted"
              aria-label={stop(name)}
              onClick={() => onChange(name, false)}
            >
              <XIcon />
            </Button>
          )}
        </span>
      ))}
      {editable && choices.length > 0 && (
        <DropdownMenu>
          <TextTooltip text={choose} repeats>
            <DropdownMenuTrigger
              render={<Button variant="outline" size="icon-xs" aria-label={choose} />}
            >
              <PlusIcon />
            </DropdownMenuTrigger>
          </TextTooltip>
          <DropdownMenuContent className="w-56">
            {choices.map((name) => (
              <DropdownMenuItem key={name} onClick={() => onChange(name, true)}>
                <FlowLabelChip name={name} />
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </span>
  );
};

type ChangeEditorProps = {
  readonly change: LabelChange;
  /** The part of `change` in the loop's `labels`, which the editor can take out. */
  readonly declared: LabelChange;
  /** Called with the list that `label` is added to (`present`) or taken out of. */
  readonly onChange: (key: "add" | "remove", label: GitHubLabelName, present: boolean) => void;
  readonly className?: string;
};

/** The labels that one moment adds and removes. A label can't be in both lists. */
export const ChangeEditor = ({ change, declared, onChange, className }: ChangeEditorProps) => {
  const flow = useFlow();
  const choices = labelChoices(flow.declared, change.add, change.remove);
  return (
    <dl
      className={cn(
        "grid grid-cols-[4rem_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 text-xs",
        className,
      )}
    >
      <dt className="flex h-5 items-center text-muted-foreground">{flowCopy.adds}</dt>
      <dd className="min-w-0">
        <LabelList
          labels={change.add}
          fixed={labelChoices(change.add, declared.add)}
          choices={choices}
          choose={flowCopy.chooseAdd}
          stop={flowCopy.stopAdding}
          onChange={(label, present) => onChange("add", label, present)}
        />
      </dd>
      <dt className="flex h-5 items-center text-muted-foreground">{flowCopy.removes}</dt>
      <dd className="min-w-0">
        <LabelList
          labels={change.remove}
          fixed={labelChoices(change.remove, declared.remove)}
          choices={choices}
          choose={flowCopy.chooseRemove}
          stop={flowCopy.stopRemoving}
          onChange={(label, present) => onChange("remove", label, present)}
        />
      </dd>
    </dl>
  );
};
