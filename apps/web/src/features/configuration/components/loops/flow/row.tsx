import { WarningIcon } from "@phosphor-icons/react";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { labelEdit } from "~/features/configuration/lib/flow/edits";
import {
  momentItem,
  momentRef,
  type FlowLoop,
  type Moment,
} from "~/features/configuration/lib/flow/model";
import { flowCopy } from "~/features/configuration/strings";
import { cn } from "~/lib/utils";
import { problemsAt, useFlow } from "./context";
import { ItemKindIcon } from "./item-kind";
import { ChangeEditor } from "./labels";

/** Returns a loop's name without its project. */
export const shortName = (loop: string) => loop.slice(loop.indexOf("/") + 1);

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

/** The row's kind of item, title, removed labels, and a mark when the server refused it. */
const RowContent = ({ loop, moment, problems }: RowContentProps) => (
  <>
    <ItemKindIcon
      kind={momentItem(loop, moment)}
      label={flowCopy.rowOn(momentItem(loop, moment))}
      className="text-muted-foreground"
    />
    <span
      className={cn("shrink-0", moment.kind === "outcome" ? "font-mono" : "text-muted-foreground")}
    >
      {momentText(moment).title}
    </span>
    {moment.change.remove.length > 0 && (
      <span className="ml-auto min-w-0 truncate text-muted-foreground">
        {flowCopy.removesInline(moment.change.remove)}
      </span>
    )}
    {problems > 0 && (
      <WarningIcon
        weight="fill"
        aria-hidden
        className="ml-auto size-3.5 shrink-0 text-destructive"
      />
    )}
  </>
);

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
                "flex h-7 w-full cursor-pointer items-center gap-2 px-3 text-left text-xs outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset aria-expanded:bg-muted/70",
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
