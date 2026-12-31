import { PencilSimpleIcon, XIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { canDeclareOutcomes, labelEdit } from "~/features/configuration/lib/flow/edits";
import {
  momentRef,
  moments,
  shortName,
  type FlowLoop,
  type LabelChange,
  type Moment,
} from "~/features/configuration/lib/flow/model";
import type { FormProblem } from "~/features/configuration/lib/forms";
import { flowCopy } from "~/features/configuration/strings";
import { cn } from "~/lib/utils";
import {
  messagesAt,
  useFlow,
  type ShownLoop,
} from "~/features/configuration/components/loops/flow/context";
import { LabelEffects } from "./effects";
import { Problems } from "./field";
import { Changes, MomentTitle } from "./moment";
import { ChangeEditor } from "~/features/configuration/components/loops/flow/labels";
import {
  momentGroup,
  type MomentGroup,
} from "~/features/configuration/components/loops/flow/moment-icon";
import { OutcomeForm } from "~/features/configuration/components/loops/flow/outcome-form";
import { momentText } from "~/features/configuration/components/loops/flow/row";

const copy = flowCopy.drawer;

type MomentGroupRuleProps = { readonly group: MomentGroup };

/** A rule with the name of the part of a run that the moments below it belong to. */
const MomentGroupRule = ({ group }: MomentGroupRuleProps) => (
  <div className="flex items-center gap-2 pt-2 pb-1 text-xs leading-5 tracking-wide text-muted-foreground">
    <span aria-hidden className="h-px flex-1 bg-border" />
    {copy.groups[group]}
  </div>
);

type MomentProps = { readonly loop: FlowLoop; readonly moment: Moment };

type MomentEditorProps = MomentProps & { readonly declared: LabelChange };

/** One moment's label editor; an outcome also renames, describes, and removes. */
const MomentEditor = ({ loop, moment, declared }: MomentEditorProps) => {
  const { edit } = useFlow();
  const [renaming, setRenaming] = useState(false);
  const outcome = moment.kind === "outcome" ? moment.outcome : null;
  if (outcome !== null && renaming)
    return <OutcomeForm loop={loop} current={outcome} close={() => setRenaming(false)} />;
  return (
    <div className="flex flex-col gap-2">
      <ChangeEditor
        change={moment.change}
        declared={declared}
        onChange={(key, label, present) =>
          edit(
            loop.name,
            labelEdit({ kind: "moment", moment: momentRef(moment), key }, label, present),
          )
        }
      />
      {outcome !== null && (
        <div className="flex gap-1">
          <Button variant="ghost" size="sm" tone="muted" onClick={() => setRenaming(true)}>
            <PencilSimpleIcon />
            {copy.renameOutcome}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            tone="muted"
            onClick={() => edit(loop.name, { _tag: "RemoveOutcome", name: outcome.name })}
          >
            <XIcon />
            {copy.removeOutcome}
          </Button>
        </div>
      )}
    </div>
  );
};

type AddOutcomeProps = { readonly loop: FlowLoop };

/** Adds an outcome with the outcome form. */
const AddOutcome = ({ loop }: AddOutcomeProps) => {
  const [adding, setAdding] = useState(false);
  return adding ? (
    <OutcomeForm loop={loop} current={null} close={() => setAdding(false)} />
  ) : (
    <Button variant="outline" size="sm" className="self-start" onClick={() => setAdding(true)}>
      {flowCopy.outcome.add}
    </Button>
  );
};

const groupOrder: ReadonlyArray<MomentGroup> = ["start", "outcomes", "ci", "stops"];

/** What a group without a moment says, or `null` for a group that always has one. */
const emptyGroup = (loop: FlowLoop, group: MomentGroup): string | null => {
  if (group === "ci") return copy.noCi;
  if (group === "outcomes") return canDeclareOutcomes(loop) ? copy.noOutcome : copy.noOutcomes;
  return null;
};

type MomentRowProps = MomentProps & {
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
  readonly problems: ReadonlyArray<string>;
};

/**
 * A moment as a row that opens its editor in a popover to its left. A row of a change that only
 * effects make has no editor.
 */
const MomentRow = ({ loop, moment, open, setOpen, problems }: MomentRowProps) => {
  const { editable } = useFlow();
  const { title, phrase } = momentText(moment);
  const content = (
    <>
      <MomentTitle
        loop={loop}
        kind={moment.kind}
        title={title}
        target={moment.target === "item" ? null : moment.target}
        className={cn("shrink-0", moment.target === "opened_issue" ? "w-52" : "w-36")}
      />
      <Changes change={moment.change} />
    </>
  );
  const rowClass =
    "-mx-2 flex min-h-8 w-[calc(100%+1rem)] items-start gap-3 rounded-md px-2 py-2 text-left text-xs leading-4";
  if (!editable || moment.declared === null) return <div className={rowClass}>{content}</div>;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={copy.editRow(title, phrase)}
            className={cn(
              rowClass,
              "cursor-pointer outline-none transition-colors duration-100 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset aria-expanded:bg-muted/60 pointer-coarse:min-h-11",
              problems.length > 0 && "ring-1 ring-destructive/60 ring-inset",
            )}
          />
        }
      >
        {content}
      </PopoverTrigger>
      <PopoverContent variant="detail" side="left" align="start" sideOffset={24} className="w-80">
        <p className="text-sm">
          <span className="font-mono font-medium">{shortName(loop.name)}</span>{" "}
          <span className="text-muted-foreground">{phrase}</span>
        </p>
        {moment.kind === "outcome" && (
          <p className="text-xs text-muted-foreground">{moment.outcome.when}</p>
        )}
        <MomentEditor loop={loop} moment={moment} declared={moment.declared} />
      </PopoverContent>
    </Popover>
  );
};

type LabelChangesProps = {
  readonly entry: ShownLoop;
  readonly problems: ReadonlyArray<FormProblem>;
};

/**
 * The label changes of a loop: its `labels` in four parts that are always there (start, outcomes,
 * CI, stops), then its `github.labels` effects. A loop that can't declare `labels` has only effects.
 */
export const LabelChanges = ({ entry, problems }: LabelChangesProps) => {
  const { editable } = useFlow();
  const [open, setOpen] = useState<string | null>(null);
  const [declaring, setDeclaring] = useState(false);
  const loop = entry.loop;
  const effects = loop.effects.length > 0 && <LabelEffects loop={loop} />;
  if (!loop.declaresLabels || (loop.labels === null && !declaring))
    return (
      <div className="flex flex-col items-start gap-2 text-sm">
        {effects || <p className="text-muted-foreground">{copy.noLabels}</p>}
        {editable && loop.declaresLabels && (
          <Button variant="outline" size="sm" onClick={() => setDeclaring(true)}>
            {copy.declareLabels}
          </Button>
        )}
      </div>
    );
  const all = moments(loop);
  return (
    <div className="flex flex-col gap-1" aria-label={copy.timeline}>
      {groupOrder.map((group) => {
        const list = all.filter((moment) => momentGroup(moment) === group);
        const note = emptyGroup(loop, group);
        return (
          <section key={group} className="flex min-w-0 flex-col">
            <MomentGroupRule group={group} />
            {list.length === 0 && note !== null && (
              <p className="py-1.5 text-xs text-muted-foreground">{note}</p>
            )}
            <ol className="flex flex-col">
              {list.map((moment) => (
                <li key={moment.id} className="flex min-w-0 flex-col pb-1">
                  <MomentRow
                    loop={loop}
                    moment={moment}
                    open={open === moment.id}
                    setOpen={(next) => setOpen(next ? moment.id : null)}
                    problems={messagesAt(problems, moment.id)}
                  />
                  {moment.kind === "outcome" && moment.target === "item" && (
                    <p className="mb-1 line-clamp-2 pl-5 text-xs text-muted-foreground">
                      {moment.outcome.when}
                    </p>
                  )}
                  <div className="flex flex-col gap-1 pl-5 empty:hidden">
                    <Problems messages={messagesAt(problems, moment.id)} />
                  </div>
                </li>
              ))}
            </ol>
            {editable && group === "outcomes" && canDeclareOutcomes(loop) && (
              <div className="pt-1 pb-2">
                <AddOutcome loop={loop} />
              </div>
            )}
          </section>
        );
      })}
      {effects}
    </div>
  );
};
