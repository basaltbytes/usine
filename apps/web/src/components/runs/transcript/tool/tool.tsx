import {
  CaretRightIcon,
  FilePlusIcon,
  FileTextIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  TerminalWindowIcon,
  UsersIcon,
  WrenchIcon,
} from "@phosphor-icons/react";
import { Option } from "effect";
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "~/components/ui/trace";
import { UsineMark } from "~/components/usine-mark";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "~/components/ui/collapsible";
import { useMessageScroller } from "~/components/ui/message-scroller";
import type { ToolCall, TranscriptTool } from "~/lib/runs/transcript/model";
import { ToolSections } from "~/components/runs/transcript/tool/content";
import { presentTool, type ToolPresentation } from "~/lib/runs/transcript/tool/presentation";
import { useTranscriptDisclosure } from "~/components/runs/transcript/grouping/disclosure";

/** The icon of each tool category. */
const toolIcons = {
  command: TerminalWindowIcon,
  read: FileTextIcon,
  edit: PencilSimpleIcon,
  write: FilePlusIcon,
  search: MagnifyingGlassIcon,
  agent: UsersIcon,
  tool: WrenchIcon,
};

type ToolDetailsProps = {
  readonly entry: ToolCall;
  readonly view: ToolPresentation;
};

const ToolDetails = ({ entry, view }: ToolDetailsProps) => {
  const state = entry.state;
  const patchFirst =
    view.category === "edit" &&
    view.output.some((section) => section._tag === "Code" && section.language === "diff");
  const input = (
    <>
      <ToolSections sections={view.input} category={view.category} />
      {Option.isNone(entry.start) && (
        <p className="text-muted-foreground">Load earlier history to see this call’s input.</p>
      )}
    </>
  );
  return (
    <>
      {!patchFirst && input}
      <div data-transcript-id={`${entry.key}:result`} className="space-y-3">
        {view.output.length > 0 ? (
          <ToolSections sections={view.output} category={view.category} />
        ) : (
          <div className="space-y-2">
            <h4 className="text-xs font-medium text-muted-foreground">
              {state._tag === "Error" ? "Error" : "Result"}
            </h4>
            <p className="text-muted-foreground">
              {state._tag === "Running"
                ? "Waiting for a result…"
                : state._tag === "Stopped"
                  ? "Session ended before a result"
                  : "No output recorded"}
            </p>
          </div>
        )}
      </div>
      {patchFirst && input}
      <Collapsible>
        <CollapsibleTrigger
          render={
            <Button
              tone="muted"
              variant="ghost"
              size="compact"
              className="data-[panel-open]:[&_svg]:rotate-90"
            />
          }
        >
          <CaretRightIcon aria-hidden="true" />
          Raw details
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-3 pt-2">
          <ToolSections
            category="tool"
            sections={[
              { _tag: "Fields", label: "Tool", fields: [{ label: "Name", value: view.name }] },
            ]}
          />
          {Option.match(entry.start, {
            onNone: () => null,
            onSome: ({ input }) => (
              <ToolSections
                category="tool"
                sections={[
                  {
                    _tag: "Code",
                    label: "Input payload",
                    text: JSON.stringify(input, null, 2),
                    language: "json",
                  },
                ]}
              />
            ),
          })}
          {(state._tag === "Finished" || state._tag === "Error") && (
            <ToolSections
              category="tool"
              sections={[
                {
                  _tag: "Code",
                  label: "Output payload",
                  text: JSON.stringify(state.output, null, 2),
                  language: "json",
                },
              ]}
            />
          )}
        </CollapsibleContent>
      </Collapsible>
    </>
  );
};

/** Returns the disclosure state of a tool call; opening it stops following the bottom of the transcript before its content expands. */
const useToolDisclosure = (key: string) => {
  const { scrollToMessage } = useMessageScroller();
  const disclosure = useTranscriptDisclosure();
  return {
    open: disclosure.state.get(key)?.open === true,
    onOpenChange: (open: boolean) => {
      if (open) scrollToMessage(key, { align: "nearest", behavior: "instant" });
      disclosure.change({ _tag: "Item", key, open });
    },
  };
};

type TranscriptToolRowProps = { readonly entry: TranscriptTool };

export const TranscriptToolRow = ({ entry }: TranscriptToolRowProps) => {
  const disclosure = useToolDisclosure(entry.key);
  const state = entry.state;
  const duration = Option.match(entry.start, {
    onNone: () => "",
    onSome: ({ receivedAt }) => {
      if (state._tag !== "Finished" && state._tag !== "Error") return "";
      const elapsed = Date.parse(state.receivedAt) - Date.parse(receivedAt);
      if (!Number.isFinite(elapsed) || elapsed < 0) return "";
      return elapsed < 1000 ? `${elapsed}ms` : `${(elapsed / 1000).toFixed(1)}s`;
    },
  });
  return (
    <ToolRow entry={entry} data-transcript-id={entry.key} duration={duration} {...disclosure} />
  );
};

type ToolRowProps = {
  readonly entry: ToolCall;
  readonly duration?: string;
  readonly open?: boolean;
  readonly onOpenChange: (open: boolean) => void;
};

export const ToolRow = ({ entry, duration, ...disclosure }: ToolRowProps) => {
  const view = presentTool(entry);
  const Icon = toolIcons[view.category];
  const status = entry.state._tag === "Finished" ? "Completed" : entry.state._tag;
  const task = view.input.find((section) => section._tag === "Text" && section.label === "Task");
  const delegated = view.category === "agent";
  return (
    <TraceCollapsible {...disclosure}>
      {delegated && (
        <p className="line-clamp-2 text-md wrap-anywhere text-muted-foreground">
          {task?._tag === "Text" ? task.text : view.subject}
        </p>
      )}
      <TraceCollapsibleTrigger
        aria-label={`${delegated ? "Delegated task" : view.title}: ${view.subject} · ${status}`}
      >
        <TraceLine
          status={status === "Running" ? "running" : status === "Error" ? "error" : undefined}
        >
          <TraceIcon>{status === "Running" ? <UsineMark running /> : <Icon />}</TraceIcon>
          <TraceTitle>
            {delegated ? "Delegated a task" : view.title}
            {!delegated && <span className="ml-2 font-mono">{view.subject}</span>}
          </TraceTitle>
          {status !== "Completed" && <span className="shrink-0">{status}</span>}
          {duration && <TraceDescription>{duration}</TraceDescription>}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <ToolDetails entry={entry} view={view} />
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
};
