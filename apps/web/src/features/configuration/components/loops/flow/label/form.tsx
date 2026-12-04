import { GitHubLabelName } from "@usine/core/label";
import { useEffect, useRef, useState } from "react";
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
import {
  colorProblem,
  defaultLabelColor,
  descriptionProblem,
  nameProblem,
} from "~/features/configuration/lib/flow/label/drafts";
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
  const { declares } = editor;
  const declared = from !== null && editor.declared.some((other) => sameLabel(other.name, from));
  const declaring = label !== null && !declared;
  const problems = {
    name: declares
      ? nameProblem(
          // A lane can name a label that isn't in the row: one that nothing declares or uses.
          [...row.map((other) => other.name), ...laneLabels(editor.lanes)],
          from,
          name,
        )
      : null,
    color: declares && color !== null && colorProblem(color) ? copy.problems.color : null,
    description: declares && descriptionProblem(description) ? copy.problems.description : null,
  };
  const invalid = Object.values(problems).some((problem) => problem !== null);
  const fields: LabelFields =
    !declares && label !== null
      ? { name: label.name, color: label.color, description: label.description }
      : {
          name: GitHubLabelName.make(
            problems.name === null ? name.trim() : (from ?? copy.defaultName),
          ),
          color: color !== null && colorProblem(color) ? (label?.color ?? null) : color,
          description: description.trim() === "" ? null : description.trim(),
        };
  const renamed = from === null ? editor.lanes : renameLaneLabel(editor.lanes, from, fields.name);
  const placed = withLaneLabel(renamed, fields.name, lane.trim() === "" ? null : lane.trim());
  const usage = label === null ? null : labelUsage(label.name, editor.loops);
  const users = usage === null ? [] : usageLoops(usage).map(shortName);

  const laneNames = labelLaneNames(editor.lanes);
  // The lanes to choose from: the project's, the chosen one, and the typed name as a new lane.
  const laneOptions = [
    ...new Set([...laneNames, lane, laneQuery.trim()].filter((option) => option !== "")),
  ];
  const submit = () => {
    if (invalid) {
      setTried(true);
      if (problems.name !== null) nameRef.current?.focus();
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
          close();
        }
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          // The browser would submit the form for this Enter too.
          event.preventDefault();
          submit();
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {(declaring || !declares) && (
        <div className="flex flex-col gap-1 text-xs text-muted-foreground">
          {declaring && <p>{copy.undeclared}</p>}
          {!declares && <p>{copy.adminOnly}</p>}
        </div>
      )}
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
            disabled={!declares}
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
      <ColorField
        value={color}
        onChange={setColor}
        problem={tried ? problems.color : null}
        disabled={!declares}
      />
      <Field label={copy.description} problem={tried ? problems.description : null}>
        {({ id, describedBy }) => (
          <Input
            id={id}
            value={description}
            disabled={!declares}
            autoComplete="off"
            aria-invalid={tried && problems.description !== null}
            aria-describedby={describedBy}
            touch
            onChange={(event) => setDescription(event.target.value)}
          />
        )}
      </Field>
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
          {label === null ? copy.add : declaring && declares ? copy.declare : copy.done}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={close}>
          {copy.cancel}
        </Button>
        {label !== null && declared && declares && (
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
