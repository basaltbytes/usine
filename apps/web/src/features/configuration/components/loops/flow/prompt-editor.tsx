import { useId, useRef, useState, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import {
  completionAt,
  payloadCompletions,
} from "~/features/configuration/components/forms/loop/completion";
import { interpolations, PromptMarkdown } from "~/features/configuration/components/prompt";
import { stringValue } from "~/features/configuration/lib/forms";
import { flowCopy } from "~/features/configuration/strings";
import { cn } from "~/lib/utils";
import { useFlow, type ShownLoop } from "./context";
import { Problems } from "~/features/configuration/components/loops/flow/drawer/field";

const copy = flowCopy.drawer;

type PromptEditorProps = {
  readonly entry: ShownLoop;
  /** The server's problems with the prompt. */
  readonly problems: ReadonlyArray<string>;
  readonly className?: string;
  readonly editorClassName?: string;
  /** Controls after Done, such as one that gives the editor more room. */
  readonly actions?: ReactNode;
  /** Whether the editor opens for writing, as in the writing sheet. */
  readonly autoFocus?: boolean;
};

/**
 * The prompt: rendered as Markdown with each `{{ }}` field outlined, and a Markdown editor that a
 * click opens, with the payload fields to insert at the cursor. Done shows it rendered again.
 */
export const PromptEditor = ({
  entry,
  problems,
  className,
  editorClassName,
  actions,
  autoFocus = false,
}: PromptEditorProps) => {
  const { editable, setField } = useFlow();
  const id = useId();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [mode, setMode] = useState<"write" | "preview">(autoFocus ? "write" : "preview");
  const [cursor, setCursor] = useState(0);
  const [fieldsOpen, setFieldsOpen] = useState(false);
  const text = stringValue(entry.value.body);
  const token = completionAt(text, cursor);
  const suggestions = payloadCompletions(entry.loop.stream)
    .filter((field) => field.startsWith(token.prefix))
    .slice(0, 12);
  const writing = editable && mode === "write";
  const showFields = writing && (fieldsOpen || token.prefix.length > 0) && suggestions.length > 0;
  const lineCount = text.trimEnd() === "" ? 0 : text.trimEnd().split("\n").length;
  const set = (body: string) => setField(entry.loop.name, "body", body);
  const insert = (field: string) => {
    const inside = /\{\{\s*$/u.test(text.slice(0, token.start));
    const piece = token.prefix.length > 0 || inside ? field : `{{ ${field} }}`;
    set(text.slice(0, token.start) + piece + text.slice(cursor));
    setFieldsOpen(false);
    requestAnimationFrame(() => {
      const at = token.start + piece.length;
      textarea.current?.focus({ preventScroll: true });
      textarea.current?.setSelectionRange(at, at);
      setCursor(at);
    });
  };
  return (
    <div className={cn("flex min-h-0 min-w-0 flex-col gap-2", className)}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <label htmlFor={id} className="text-xs font-medium">
          {copy.prompt}
        </label>
        <span className="text-xs text-muted-foreground tabular-nums">
          {copy.promptCounts(lineCount, interpolations(text).length)}
        </span>
        <span className="ml-auto flex items-center gap-1">
          {writing && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              tone="muted"
              onClick={() => setMode("preview")}
            >
              {copy.done}
            </Button>
          )}
          {editable && actions}
        </span>
      </div>
      {writing ? (
        <textarea
          id={id}
          value={text}
          spellCheck={false}
          ref={(element) => {
            textarea.current = element;
            // Focus without scrolling: a focus scroll also moves the app shell.
            if (element !== null && element.dataset.focused === undefined) {
              element.dataset.focused = "true";
              element.focus({ preventScroll: true });
            }
          }}
          aria-describedby={`${id}-hint`}
          className={cn(
            // 16px text on phones and coarse pointers, as the `touch` inputs, so iOS doesn't zoom.
            "max-sm:text-lg pointer-coarse:text-lg",
            "min-h-40 w-full flex-1 resize-none rounded-md border border-input bg-card px-3 py-2 font-mono text-xs leading-5 caret-primary outline-none [field-sizing:fixed] [tab-size:2] focus-visible:border-ring/70 focus-visible:ring-2 focus-visible:ring-ring/25 focus-visible:ring-inset",
            editorClassName,
          )}
          onChange={(event) => {
            setCursor(event.target.selectionStart);
            set(event.target.value);
          }}
          onSelect={(event) => setCursor(event.currentTarget.selectionStart)}
          onKeyDown={(event) => {
            if (event.ctrlKey && event.code === "Space") {
              event.preventDefault();
              setFieldsOpen(true);
            }
            if (event.key === "Escape" && showFields) {
              event.stopPropagation();
              setFieldsOpen(false);
              setCursor(-1);
            }
          }}
        />
      ) : editable ? (
        // The prompt reads as text; a click anywhere in it starts editing.
        <div
          id={id}
          role="button"
          tabIndex={0}
          aria-label={copy.editPrompt}
          className={cn(
            "-mx-2 min-h-40 flex-1 cursor-text overflow-y-auto rounded-md px-2 py-1 wrap-anywhere outline-none transition-colors duration-150 ease-out hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset",
            editorClassName,
          )}
          onClick={() => setMode("write")}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            setMode("write");
          }}
        >
          {text.trim() === "" ? (
            <p className="text-sm text-muted-foreground">{copy.emptyPrompt}</p>
          ) : (
            <PromptMarkdown template={text} />
          )}
        </div>
      ) : (
        <div
          id={id}
          className={cn(
            "-mx-2 min-h-40 flex-1 overflow-y-auto px-2 py-1 wrap-anywhere",
            editorClassName,
          )}
        >
          <PromptMarkdown template={text} />
        </div>
      )}
      <div
        id={`${id}-hint`}
        className="flex min-h-5 flex-wrap items-center gap-1 text-xs text-muted-foreground"
      >
        {showFields ? (
          <>
            <span className="mr-1">{copy.insert}</span>
            {suggestions.map((field) => (
              <Button
                key={field}
                type="button"
                font="mono"
                variant="outline"
                size="xs"
                onClick={() => insert(field)}
              >
                {field}
              </Button>
            ))}
          </>
        ) : writing ? (
          <>
            {copy.promptHint.before} <code className="font-mono">{"{{ item.number }}"}</code>{" "}
            {copy.promptHint.after}{" "}
            <button
              type="button"
              className="cursor-pointer rounded-sm text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
              onClick={() => {
                setFieldsOpen(true);
                setCursor(textarea.current?.selectionStart ?? text.length);
              }}
            >
              {copy.promptHint.fields}
            </button>{" "}
            {copy.promptHint.end}
          </>
        ) : null}
      </div>
      <Problems messages={problems} />
    </div>
  );
};
