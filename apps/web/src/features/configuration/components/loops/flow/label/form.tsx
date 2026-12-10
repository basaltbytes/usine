import { GitHubLabelName } from "@usine/core/label";
import { useEffect, useRef, useState } from "react";
import { ErrorAlert } from "~/components/error-alert";
import { Button } from "~/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "~/components/ui/combobox";
import { Input } from "~/components/ui/input";
import {
  labelUsage,
  sameLabel,
  usageLoops,
  type FlowLabel,
  type LabelFields,
} from "~/features/configuration/lib/flow/graph";
import { defaultLabelColor, nameProblem } from "~/features/configuration/lib/flow/label/drafts";
import { labelJson, labelKey } from "~/features/configuration/lib/flow/label/store";
import { useDraftCheck } from "~/features/configuration/hooks/entity-draft";
import {
  labelLaneNames,
  laneLabels,
  renameLaneLabel,
  withLaneLabel,
} from "~/features/configuration/lib/flow/lanes";
import { shortName } from "~/features/configuration/lib/flow/model";
import { flowCopy } from "~/features/configuration/strings";
import { cn } from "~/lib/utils";
import { useFlow, type LabelEditor } from "~/features/configuration/components/loops/flow/context";
import { ColorField } from "./color";
import { Field } from "./parts";
import { LabelRemoval } from "./removal";

const copy = flowCopy.label;

type LabelFormProps = {
  /** The label to edit, or `null` for a new one. */
  readonly label: FlowLabel | null;
  readonly editor: LabelEditor;
  /** Called after Done, Cancel, or Delete. */
  readonly close: () => void;
  readonly className?: string;
};

/**
 * Declares, renames, colors, describes, places, or deletes one label. Fields apply on Done;
 * Escape cancels. A rename changes every loop of the project that uses the label.
 */
export const LabelForm = ({ label, editor, close, className }: LabelFormProps) => {
  const { labels: row } = useFlow();
  const from = label?.name ?? null;
  const [name, setName] = useState<string>(label?.name ?? "");
  const [color, setColor] = useState<string | null>(
    label === null ? defaultLabelColor : label.color,
  );
  const [description, setDescription] = useState(label?.description ?? "");
  const [lane, setLane] = useState(label?.lane ?? "");
  const [laneQuery, setLaneQuery] = useState("");
  const [tried, setTried] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Focuses the name field in the DOM once, without the scroll that would also move the app shell; touch keyboards stay closed.
  useEffect(() => {
    if (!("ontouchstart" in window)) nameRef.current?.focus({ preventScroll: true });
  }, []);
  const declared = from !== null && editor.declared.some((other) => sameLabel(other.name, from));
  const declaring = label !== null && !declared;
  const named = nameProblem(
    // A lane can name a label that isn't in the row: one that nothing declares or uses.
    [...row.map((other) => other.name), ...laneLabels(editor.lanes)],
    from,
    name,
  );
  const labelName = GitHubLabelName.make(named === null ? name.trim() : (from ?? copy.defaultName));
  const trimmed = description.trim() === "" ? null : description.trim();
  // The server checks the color and the description against the label schema while they change.
  const check = useDraftCheck(
    labelKey(editor.project, labelName),
    {
      mode: "form",
      value: labelJson({ name: labelName, color, description: trimmed }),
    },
    color !== (label === null ? defaultLabelColor : label.color) ||
      trimmed !== (label?.description ?? null),
  );
  const refused = (field: string) => check.problems.some(({ path }) => path[0] === field);
  const problems = {
    name: named,
    color: refused("color") ? copy.problems.color : null,
    description: refused("description") ? copy.problems.description : null,
  };
  // The label form has no field for any other problem the server finds.
  const otherProblems = check.problems.filter(
    ({ path }) => path[0] !== "color" && path[0] !== "description",
  );
  const fields: LabelFields = { name: labelName, color, description: trimmed };
  const renamed = from === null ? editor.lanes : renameLaneLabel(editor.lanes, from, fields.name);
  const placed = withLaneLabel(renamed, fields.name, lane.trim() === "" ? null : lane.trim());
  const usage = label === null ? null : labelUsage(label.name, editor.loops);
  const users = usage === null ? [] : usageLoops(usage).map(shortName);

  const laneNames = labelLaneNames(editor.lanes);
  // The lanes to choose from: the project's, the chosen one, and the typed name as a new lane.
  const laneOptions = [
    ...new Set([...laneNames, lane, laneQuery.trim()].filter((option) => option !== "")),
  ];
  // Done waits for the server's check of the current draft, unless Cancel or Escape comes first.
  const checking = useRef(false);
  const canceled = useRef(false);
  const cancel = () => {
    canceled.current = true;
    close();
  };
  const submit = async () => {
    if (checking.current || canceled.current) return;
    checking.current = true;
    const answer = await check.checkNow().catch(() => null);
    checking.current = false;
    if (canceled.current) return;
    if (named !== null || answer === null || answer.length > 0) {
      setTried(true);
      if (named !== null) nameRef.current?.focus();
      return;
    }
    editor.apply(from, fields, placed);
    close();
  };

  if (confirming && label !== null)
    return (
      <LabelRemoval
        name={label.name}
        isNew={!editor.stored.some((other) => sameLabel(other.name, label.name))}
        users={users}
        remove={() => {
          editor.remove(label.name);
          close();
        }}
        cancel={() => setConfirming(false)}
        className={className}
      />
    );

  return (
    <form
      noValidate
      className={cn("flex flex-col gap-4 text-sm", className)}
      onKeyDown={(event) => {
        // Escape on the open lane list closes only that list.
        const onOpenList =
          event.target instanceof Element && event.target.matches('[aria-expanded="true"]');
        if (event.key === "Escape" && !onOpenList) {
          event.stopPropagation();
          cancel();
        }
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          // The browser would submit the form for this Enter too.
          event.preventDefault();
          void submit();
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {declaring && <p className="text-xs text-muted-foreground">{copy.undeclared}</p>}
      <Field
        label={copy.name}
        problem={tried && problems.name !== null ? copy.problems[problems.name] : null}
        hint={label !== null && users.length > 0 ? copy.renames : undefined}
      >
        {({ id, describedBy }) => (
          <Input
            ref={nameRef}
            id={id}
            value={name}
            spellCheck={false}
            autoComplete="off"
            data-1p-ignore
            aria-invalid={tried && problems.name !== null}
            aria-describedby={describedBy}
            touch
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </Field>
      <ColorField value={color} onChange={setColor} problem={tried ? problems.color : null} />
      <Field label={copy.description} problem={tried ? problems.description : null}>
        {({ id, describedBy }) => (
          <Input
            id={id}
            value={description}
            autoComplete="off"
            aria-invalid={tried && problems.description !== null}
            aria-describedby={describedBy}
            touch
            onChange={(event) => setDescription(event.target.value)}
          />
        )}
      </Field>
      {check.failure !== null && <ErrorAlert message={check.failure} />}
      {tried &&
        otherProblems.map(({ path, message }) => (
          <ErrorAlert key={`${path.join(".")}:${message}`} message={message} />
        ))}
      <Field label={copy.lane} hint={copy.laneHint}>
        {({ id, describedBy }) => (
          <Combobox<string>
            items={laneOptions}
            autoHighlight
            value={lane === "" ? null : lane}
            onValueChange={(next) => setLane(next ?? "")}
            onInputValueChange={setLaneQuery}
          >
            <ComboboxInput
              id={id}
              placeholder={flowCopy.noLane}
              aria-describedby={describedBy}
              showClear={lane !== ""}
            />
            <ComboboxContent>
              <ComboboxList>
                {(option: string) => (
                  <ComboboxItem key={option} value={option}>
                    {option === lane || editor.lanes.some((other) => other.name === option)
                      ? option
                      : copy.newLane(option)}
                  </ComboboxItem>
                )}
              </ComboboxList>
            </ComboboxContent>
          </Combobox>
        )}
      </Field>
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm">
          {label === null ? copy.add : declaring ? copy.declare : copy.done}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={cancel}>
          {copy.cancel}
        </Button>
        {label !== null && declared && (
          <Button
            type="button"
            variant="destructive-link"
            size="sm"
            className="ml-auto"
            onClick={() => setConfirming(true)}
          >
            {copy.remove}
          </Button>
        )}
      </div>
    </form>
  );
};
