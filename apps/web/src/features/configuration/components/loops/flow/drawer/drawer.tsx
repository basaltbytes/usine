import {
  ArrowsOutSimpleIcon,
  CaretDownIcon,
  WarningCircleIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { TextTooltip } from "~/components/text-tooltip";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Conflict } from "~/features/configuration/components/editor/conflict";
import type { PauseLoop } from "~/features/configuration/components/loops/list";
import { entityKey } from "~/features/configuration/lib/entities";
import { shortName } from "~/features/configuration/lib/flow/model";
import type { DraftFailure } from "~/features/configuration/lib/flow/save";
import { useLoopCheck } from "~/features/configuration/hooks/loop-check";
import { rejectionMessage } from "~/lib/api";
import { flowCopy } from "~/features/configuration/strings";
import { itemKindLabel } from "~/lib/strings";
import {
  messagesAt,
  useFlow,
  type FlowAgent,
  type ShownLoop,
} from "~/features/configuration/components/loops/flow/context";
import { AgentField } from "./agent";
import { LabelChanges } from "./labels";
import { SettingsFields } from "./settings";
import { ConditionField, StreamField, TriggerLabels } from "./trigger";
import { ItemKindIcon } from "~/features/configuration/components/loops/flow/item-kind";
import { PromptEditor } from "~/features/configuration/components/loops/flow/prompt-editor";
import { RunState } from "~/features/configuration/components/loops/flow/run-state";

const copy = flowCopy.drawer;

/** The id of the drawer's heading, which takes the focus when the drawer opens. */
export const drawerHeadingId = "flow-loop-panel";

type SectionProps = { readonly title: string; readonly children: ReactNode };

/** A section of the drawer that its heading opens and closes. It starts open. */
const Section = ({ title, children }: SectionProps) => (
  <Collapsible defaultOpen render={<section className="border-t border-border" />}>
    <h3>
      <CollapsibleTrigger
        render={
          <button
            type="button"
            className="group/section flex h-12 w-full cursor-pointer items-center justify-between px-4 text-left text-sm font-semibold outline-none transition-colors duration-150 ease-out hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
          />
        }
      >
        {title}
        <CaretDownIcon
          aria-hidden
          className="size-3.5 text-muted-foreground transition-transform duration-(--duration-fast) ease-out group-data-panel-open/section:rotate-180"
        />
      </CollapsibleTrigger>
    </h3>
    <CollapsibleContent className="flex flex-col gap-4 px-4 pt-1 pb-5">
      {children}
    </CollapsibleContent>
  </Collapsible>
);

type WritingSheetProps = {
  readonly entry: ShownLoop;
  readonly problems: ReadonlyArray<string>;
  /** The canvas, whose left edge and top the sheet starts at. */
  readonly pane: RefObject<HTMLElement | null>;
  readonly close: () => void;
};

/** The app bar's height and the work panel's inset: the sheet and the drawer start below. */
const TOP = 68;

/** The prompt with the canvas's room, over the canvas; the drawer stays beside it. */
const WritingSheet = ({ entry, problems, pane, close }: WritingSheetProps) => {
  const [box, setBox] = useState<{ readonly left: number; readonly top: number } | null>(null);
  // The page scrolls under a fixed sheet: it follows the canvas's left edge and top.
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Tracks the canvas's box through the browser's scroll and resize events.
  useLayoutEffect(() => {
    const measure = () => {
      const rect = pane.current?.getBoundingClientRect();
      if (rect !== undefined) setBox({ left: rect.left, top: Math.max(rect.top, TOP) });
    };
    measure();
    document.addEventListener("scroll", measure, true);
    window.addEventListener("resize", measure);
    return () => {
      document.removeEventListener("scroll", measure, true);
      window.removeEventListener("resize", measure);
    };
  }, [pane]);
  return (
    <div
      role="region"
      aria-label={copy.promptOf(shortName(entry.loop.name))}
      style={
        box === null
          ? undefined
          : { "--sheet-left": `${box.left}px`, "--sheet-top": `${box.top}px` }
      }
      className="fixed inset-0 top-(--sheet-top) left-(--sheet-left) z-20 flex flex-col bg-background px-5 pt-1 pb-6 duration-200 ease-out animate-in fade-in-0 slide-in-from-right-2 motion-reduce:animate-none md:right-[28.5rem] md:bottom-2"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        close();
      }}
    >
      <div className="mx-auto flex min-h-0 w-full max-w-[100ch] flex-1 flex-col">
        <PromptEditor
          entry={entry}
          problems={problems}
          autoFocus
          className="flex-1"
          editorClassName="flex-1"
          actions={
            <Button size="sm" onClick={close}>
              {copy.done}
            </Button>
          }
        />
      </div>
    </div>
  );
};

type LoopDrawerProps = {
  readonly entry: ShownLoop;
  readonly roster: ReadonlyArray<FlowAgent>;
  /** The project's loops, by name, that can fix CI. */
  readonly loops: ReadonlyArray<string>;
  readonly failure: DraftFailure | undefined;
  readonly pause: PauseLoop | null;
  /** The canvas, for the writing sheet. */
  readonly pane: RefObject<HTMLElement | null>;
  readonly reload: () => void;
  readonly close: () => void;
};

/**
 * The selected loop, in four sections that open and close: its triggers, its agent and prompt,
 * the labels that usine changes at each moment of a run, and its other settings. Escape closes it.
 */
export const LoopDrawer = ({
  entry,
  roster,
  loops,
  failure,
  pause,
  pane,
  reload,
  close,
}: LoopDrawerProps) => {
  const { editable } = useFlow();
  const [writing, setWriting] = useState(false);
  const check = useLoopCheck(entry.loop.name, entry.value, editable);
  const problems = [...(failure?._tag === "Invalid" ? failure.problems : []), ...check.problems];
  const general = messagesAt(problems, "loop");
  return (
    <>
      {writing && (
        <WritingSheet
          entry={entry}
          problems={messagesAt(problems, "prompt")}
          pane={pane}
          close={() => setWriting(false)}
        />
      )}
      <aside
        aria-labelledby={drawerHeadingId}
        data-slot="flow-drawer"
        className="relative flex min-h-0 w-full flex-col overflow-y-auto border-t border-border bg-background pb-20 md:fixed md:top-29 md:right-5 md:bottom-5 md:z-30 md:w-112 md:rounded-xl md:border-t-0 md:shadow-raised md:ring-1 md:ring-foreground/12"
      >
        <header className="sticky top-0 z-10 flex flex-col gap-2 rounded-t-xl bg-background px-4 pt-4 pb-4">
          <div className="flex min-w-0 items-center gap-2">
            <h2
              id={drawerHeadingId}
              tabIndex={-1}
              className="min-w-0 truncate font-mono text-md font-semibold outline-none"
            >
              {shortName(entry.loop.name)}
            </h2>
            <TextTooltip text={flowCopy.runsOn(entry.loop.kind)}>
              <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                <ItemKindIcon kind={entry.loop.kind} label={null} />
                {itemKindLabel(entry.loop.kind)}
              </span>
            </TextTooltip>
            <Button
              variant="ghost"
              size="icon-sm"
              tone="muted"
              className="ml-auto"
              aria-label={flowCopy.panel.close}
              onClick={close}
            >
              <XIcon />
            </Button>
          </div>
          <RunState loop={entry.loop.name} paused={entry.paused} pause={pause} />
          {general.length > 0 && (
            <div role="alert" className="flex gap-1.5 text-xs text-destructive wrap-anywhere">
              <WarningCircleIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <div className="flex flex-col gap-1">
                <p>{copy.refused}</p>
                {general.map((message) => (
                  <p key={message} className="whitespace-pre-wrap">
                    {message}
                  </p>
                ))}
              </div>
            </div>
          )}
        </header>
        {failure?._tag === "Stale" && (
          <div className="px-4 pb-4">
            <Conflict
              entity={entityKey("loop", entry.loop.name)}
              before={entry.read.text}
              number={entry.read.number}
              reload={reload}
              disabled={!editable}
              message={flowCopy.conflict}
              reloadLabel={flowCopy.reload}
            />
          </div>
        )}
        {failure?._tag === "Failed" && (
          <div className="px-4 pb-4">
            <ErrorAlert message={failure.message} />
          </div>
        )}
        {check.error !== null && (
          <div className="px-4 pb-4">
            <ErrorAlert message={rejectionMessage(check.error)} />
          </div>
        )}
        <Section title={copy.sections.triggers}>
          <StreamField entry={entry} problems={problems} />
          <TriggerLabels entry={entry} />
          <ConditionField entry={entry} problems={problems} />
        </Section>
        <Section title={copy.sections.task}>
          <AgentField entry={entry} roster={roster} problems={problems} />
          <PromptEditor
            entry={entry}
            problems={messagesAt(problems, "prompt")}
            editorClassName="h-72 flex-none"
            actions={
              <TextTooltip text={copy.larger} repeats>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  tone="muted"
                  aria-label={copy.larger}
                  aria-pressed={writing}
                  onClick={() => setWriting(!writing)}
                >
                  <ArrowsOutSimpleIcon />
                </Button>
              </TextTooltip>
            }
          />
        </Section>
        <Section title={copy.sections.labels}>
          <LabelChanges entry={entry} problems={problems} />
        </Section>
        <Section title={copy.sections.more}>
          <SettingsFields entry={entry} loops={loops} problems={problems} />
        </Section>
      </aside>
    </>
  );
};
