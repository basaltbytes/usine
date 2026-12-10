import { WarningIcon } from "@phosphor-icons/react";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { labelEdit } from "~/features/configuration/lib/flow/edits";
import {
  momentItem,
  momentRef,
  shortName,
  type FlowLoop,
  type LabelChange,
  type Moment,
} from "~/features/configuration/lib/flow/model";
import { includesLabel } from "~/features/configuration/lib/flow/graph";
import { flowCopy } from "~/features/configuration/strings";
import { itemKindLabel } from "~/lib/strings";
import { cn } from "~/lib/utils";
import { problemsAt, useFlow } from "./context";
import { ItemKindIcon } from "./item-kind";
import { accentColor } from "~/features/configuration/components/loops/flow/label/node";
import { ChangeEditor } from "./labels";
import { MomentIcon } from "./moment-icon";

/** Returns the row title of `moment`, and the phrase that says when usine applies it. */
export const momentText = (moment: Moment) =>
  moment.kind === "outcome"
    ? { title: moment.outcome.name, phrase: flowCopy.outcomePhrase(moment.outcome.name) }
    : flowCopy.moments[moment.kind];

type RowContentProps = {
  readonly loop: FlowLoop;
  readonly moment: Moment;
  readonly problems: number;
};

type LabelTokenProps = {
  readonly name: string;
  /** `add` and `remove` put `+` or `−` before the name; a removed label is grey. */
  readonly change?: "add" | "remove";
};

/** A label's name as text in the label's color, for the lines of a loop node. */
export const LabelToken = ({ name, change }: LabelTokenProps) => {
  const { labels } = useFlow();
  const label = labels.find((entry) => includesLabel([entry.name], name));
  return (
    <span
      className={cn(
        "min-w-0 truncate",
        change === "remove" && "text-muted-foreground",
        change !== "remove" && label !== undefined && "text-(--token)",
      )}
      style={
        change === "remove" || label === undefined ? undefined : { "--token": accentColor(label) }
      }
    >
      {change !== undefined && (
        <>
          <span aria-hidden>{change === "add" ? "+ " : "− "}</span>
          <span className="sr-only">{change === "add" ? flowCopy.adds : flowCopy.removes} </span>
        </>
      )}
      {name}
    </span>
  );
};

type ChangeTokensProps = { readonly change: LabelChange };

/** The labels a row adds, then the ones it removes, or a dash for a row that changes none. */
const ChangeTokens = ({ change }: ChangeTokensProps) => (
  <span className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden">
    {change.add.map((name) => (
      <LabelToken key={`add:${name}`} name={name} change="add" />
    ))}
    {change.remove.map((name) => (
      <LabelToken key={`remove:${name}`} name={name} change="remove" />
    ))}
  </span>
);

/**
 * The row's moment, the kind of item when it isn't the one the loop runs on, the labels it adds
 * and removes, and a mark when the server refused it.
 */
const RowContent = ({ loop, moment, problems }: RowContentProps) => {
  const item = momentItem(loop, moment);
  return (
    <>
      <span className="flex w-32 shrink-0 items-center gap-1.5 overflow-hidden">
        <MomentIcon moment={moment} />
        <span
          className={cn(
            "truncate",
            moment.kind === "outcome" ? "font-mono" : "text-muted-foreground",
          )}
        >
          {momentText(moment).title}
        </span>
        {item !== loop.kind && (
          <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
            <ItemKindIcon kind={item} label={null} />
            {itemKindLabel(item)}
          </span>
        )}
      </span>
      <ChangeTokens change={moment.change} />
      {problems > 0 && (
        <WarningIcon weight="fill" aria-hidden className="size-3.5 shrink-0 text-destructive" />
      )}
    </>
  );
};

type FlowRowProps = { readonly loop: FlowLoop; readonly moment: Moment };

/** A row of a loop node: what usine changes at one moment. It opens the row's editor. */
export const FlowRow = ({ loop, moment }: FlowRowProps) => {
  const { editable, edit, failures, open, setOpen } = useFlow();
  const problems = problemsAt(failures.get(loop.name), moment.id);
  const { phrase } = momentText(moment);
  if (!editable)
    return (
      <li className="flex h-7 items-center gap-2 px-3 text-xs">
        <RowContent loop={loop} moment={moment} problems={problems.length} />
      </li>
    );
  const isOpen = open?.loop === loop.name && open.moment === moment.id;
  return (
    <li>
      <Popover
        open={isOpen}
        onOpenChange={(next) => setOpen(next ? { loop: loop.name, moment: moment.id } : null)}
      >
        <PopoverTrigger
          render={
            <button
              type="button"
              aria-label={flowCopy.rowLabel(shortName(loop.name), phrase)}
              className={cn(
                "flex h-7 w-full cursor-pointer items-center gap-2 px-3 text-left text-xs outline-none transition-colors duration-150 ease-out hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset aria-expanded:bg-muted/70",
                problems.length > 0 && "ring-1 ring-destructive/60 ring-inset",
              )}
            />
          }
        >
          <RowContent loop={loop} moment={moment} problems={problems.length} />
        </PopoverTrigger>
        <PopoverContent
          variant="detail"
          side="right"
          align="start"
          sideOffset={14}
          className="w-80"
        >
          <p className="text-sm">
            <span className="font-mono font-medium">{shortName(loop.name)}</span>{" "}
            <span className="text-muted-foreground">{phrase}</span>
          </p>
          {moment.kind === "outcome" && (
            <p className="text-xs text-muted-foreground">{moment.outcome.when}</p>
          )}
          {problems.map((problem) => (
            <p key={problem} role="alert" className="text-xs text-destructive">
              {problem}
            </p>
          ))}
          <ChangeEditor
            change={moment.change}
            onChange={(key, label, present) =>
              edit(
                loop.name,
                labelEdit({ kind: "moment", moment: momentRef(moment), key }, label, present),
              )
            }
          />
        </PopoverContent>
      </Popover>
    </li>
  );
};
