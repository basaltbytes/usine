import { PencilSimpleIcon, PlusIcon, XIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { ConfigurationRevisionNumber } from "@usine/config/configuration";
import { useId, useState, type ReactNode } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { Button } from "~/components/ui/button";
import { Conflict } from "~/features/configuration/components/editor/conflict";
import {
  canDeclareOutcomes,
  canRemoveStartLabel,
  labelChoices,
  labelEdit,
} from "~/features/configuration/lib/flow/edits";
import { entityKey } from "~/features/configuration/lib/entities";
import {
  momentRef,
  moments,
  type FlowLoop,
  type Moment,
} from "~/features/configuration/lib/flow/model";
import { flowCopy } from "~/features/configuration/strings";
import { triggerLabel } from "~/lib/strings";
import { cn } from "~/lib/utils";
import { problemsAt, useFlow } from "./context";
import { ItemKindIcon } from "./item-kind";
import { ChangeEditor, LabelList } from "./labels";
import { OutcomeForm } from "./outcome-form";
import { momentText, shortName } from "./row";

/** The id of the side panel's heading, which takes the focus when the panel opens. */
export const panelHeadingId = "flow-loop-panel";

type SectionProps = { readonly title: string; readonly children: ReactNode };

const Section = ({ title, children }: SectionProps) => {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h3 id={id} className="text-xs font-medium text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
};

type ProblemsProps = { readonly messages: ReadonlyArray<string> };

const Problems = ({ messages }: ProblemsProps) =>
  messages.map((message) => (
    <p key={message} role="alert" className="text-xs text-destructive">
      {message}
    </p>
  ));

type MomentItemProps = { readonly loop: FlowLoop; readonly moment: Moment };

const MomentItem = ({ loop, moment }: MomentItemProps) => {
  const { editable, edit, failures } = useFlow();
  const [editing, setEditing] = useState(false);
  const outcome = moment.kind === "outcome" ? moment.outcome : null;
  if (outcome !== null && editing)
    return (
      <li>
        <OutcomeForm loop={loop} current={outcome} close={() => setEditing(false)} />
      </li>
    );
  return (
    <li className="group/actions flex flex-col gap-1.5">
      <div className="flex min-h-5 items-center gap-1">
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-sm",
            outcome === null ? "text-muted-foreground" : "font-mono",
          )}
        >
          {momentText(moment).title}
        </span>
        {outcome !== null && editable && (
          <>
            <Button
              variant="ghost"
              size="icon-xs"
              tone="muted"
              visibility="contextual"
              aria-label={flowCopy.outcome.edit(outcome.name)}
              onClick={() => setEditing(true)}
            >
              <PencilSimpleIcon />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              tone="muted"
              visibility="contextual"
              aria-label={flowCopy.outcome.remove(outcome.name)}
              onClick={() => edit(loop.name, { _tag: "RemoveOutcome", name: outcome.name })}
            >
              <XIcon />
            </Button>
          </>
        )}
      </div>
      {outcome !== null && <p className="text-xs text-muted-foreground">{outcome.when}</p>}
      <ChangeEditor
        change={moment.change}
        onChange={(key, label, present) =>
          edit(
            loop.name,
            labelEdit({ kind: "moment", moment: momentRef(moment), key }, label, present),
          )
        }
      />
      <Problems messages={problemsAt(failures.get(loop.name), moment.id)} />
    </li>
  );
};

type LoopPanelProps = {
  readonly loop: FlowLoop;
  readonly agent: string;
  /** The loop as the draft's read had it, for the diff of a conflict. */
  readonly read: { readonly text: string; readonly number: ConfigurationRevisionNumber };
  readonly reload: () => void;
  readonly close: () => void;
};

/**
 * The selected loop: what it starts on, every moment at which usine changes labels, including the
 * ones that change none, and its outcomes. Escape closes it.
 */
export const LoopPanel = ({ loop, agent, read, reload, close }: LoopPanelProps) => {
  const { editable, declared, edit, failures } = useFlow();
  const [adding, setAdding] = useState(false);
  const failure = failures.get(loop.name);
  const key = entityKey("loop", loop.name);
  const startChoices = labelChoices(declared, loop.label, loop.without);
  return (
    <aside
      aria-labelledby={panelHeadingId}
      className="flex min-h-0 w-full flex-col gap-5 overflow-y-auto border-t border-border p-4 md:w-88 md:shrink-0 md:border-t-0 md:border-l"
    >
      <header className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h2
            id={panelHeadingId}
            tabIndex={-1}
            className="truncate font-mono text-md font-semibold outline-none"
          >
            {shortName(loop.name)}
          </h2>
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <ItemKindIcon kind={loop.stream} label={flowCopy.runsOn(loop.stream)} />
            {agent} · {triggerLabel(loop.stream)}
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          tone="muted"
          aria-label={flowCopy.panel.close}
          onClick={close}
        >
          <XIcon />
        </Button>
      </header>
      {failure?._tag === "Stale" && (
        <Conflict
          entity={key}
          before={read.text}
          number={read.number}
          reload={reload}
          message={flowCopy.conflict}
          reloadLabel={flowCopy.reload}
        />
      )}
      {failure?._tag === "Failed" && <ErrorAlert message={failure.message} />}
      {failure?._tag === "Invalid" && problemsAt(failure, "loop").length > 0 && (
        <div role="alert" className="flex flex-col gap-1 text-xs text-destructive">
          <p>{flowCopy.panel.refused}</p>
          {problemsAt(failure, "loop").map((message) => (
            <p key={message}>{message}</p>
          ))}
        </div>
      )}
      <Section title={flowCopy.panel.startsOn}>
        <LabelList
          labels={loop.label}
          choices={startChoices}
          choose={flowCopy.panel.chooseStart}
          stop={flowCopy.panel.stopStarting}
          removable={canRemoveStartLabel(loop)}
          onChange={(label, present) =>
            edit(loop.name, labelEdit({ kind: "trigger", key: "label" }, label, present))
          }
        />
      </Section>
      <Section title={flowCopy.panel.skips}>
        <LabelList
          labels={loop.without}
          choices={startChoices}
          choose={flowCopy.panel.chooseSkip}
          stop={flowCopy.panel.stopSkipping}
          onChange={(label, present) =>
            edit(loop.name, labelEdit({ kind: "trigger", key: "without" }, label, present))
          }
        />
        <Problems messages={problemsAt(failure, "trigger")} />
      </Section>
      <Section title={flowCopy.panel.changes}>
        <ul className="flex flex-col gap-4">
          {moments(loop).map((moment) => (
            <MomentItem key={moment.id} loop={loop} moment={moment} />
          ))}
        </ul>
        {editable &&
          canDeclareOutcomes(loop) &&
          (adding ? (
            <OutcomeForm loop={loop} current={null} close={() => setAdding(false)} />
          ) : (
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              onClick={() => setAdding(true)}
            >
              <PlusIcon />
              {flowCopy.outcome.add}
            </Button>
          ))}
      </Section>
      <Link
        to="/configuration/loops/$loop"
        params={{ loop: loop.name }}
        className="text-sm text-primary hover:underline"
      >
        {flowCopy.panel.openEditor}
      </Link>
    </aside>
  );
};
