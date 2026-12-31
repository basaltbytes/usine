import { useId } from "react";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { ExpressionField } from "~/features/configuration/components/forms/loop/expression";
import {
  canRemoveStartLabel,
  labelChoices,
  labelEdit,
} from "~/features/configuration/lib/flow/edits";
import { fieldValue, stringValue, type FormProblem } from "~/features/configuration/lib/forms";
import { objectValue } from "~/lib/configuration/json";
import { flowCopy } from "~/features/configuration/strings";
import {
  messagesAt,
  useFlow,
  type ShownLoop,
} from "~/features/configuration/components/loops/flow/context";
import { Problems } from "./field";
import { ItemKindIcon } from "~/features/configuration/components/loops/flow/item-kind";
import { LabelList } from "~/features/configuration/components/loops/flow/labels";
import { streamNamed, useStream, useStreams } from "~/lib/configuration/capabilities";
import { streamLabel } from "~/lib/strings";
import type { StreamView } from "@usine/api/configuration";

const copy = flowCopy.drawer;

type TriggerProps = { readonly entry: ShownLoop; readonly problems: ReadonlyArray<FormProblem> };

/**
 * The streams of items that a loop can run on, as buttons. A loop on any other stream, such as a
 * schedule, shows its stream's name.
 */
export const StreamField = ({ entry, problems }: TriggerProps) => {
  const { editable, setField } = useFlow();
  const id = useId();
  const streams = useStreams().filter(({ subject }) => subject === "item");
  const shown = (stream: StreamView) => (
    <>
      <ItemKindIcon kind={stream.pullRequest ? "pr" : "issue"} label={null} />
      {streamLabel(stream)}
    </>
  );
  const current = streamNamed(streams, entry.loop.stream);
  return (
    <div className="flex flex-col gap-1.5">
      <span id={id} className="text-xs font-medium">
        {copy.runsOn}
      </span>
      {editable && current !== undefined ? (
        <ToggleGroup
          aria-labelledby={id}
          variant="outline"
          size="sm"
          spacing={0}
          value={[entry.loop.stream]}
          onValueChange={([name]) => {
            const next = streamNamed(streams, name);
            if (next === undefined) return;
            setField(entry.loop.name, "trigger.on", next.name);
            // The drawer hides the fields that the new stream doesn't have, and the server refuses
            // their values.
            for (const key of ["check", "labels"] as const)
              if (!next.loopKeys.includes(key) && objectValue(entry.value[key])._tag === "Some")
                setField(entry.loop.name, key, { _tag: "None" });
            if (!next.labels)
              for (const key of ["label", "without"] as const)
                setField(entry.loop.name, `trigger.${key}`, undefined);
          }}
        >
          {streams.map((stream) => (
            <ToggleGroupItem key={stream.name} value={stream.name}>
              {shown(stream)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      ) : (
        <p aria-labelledby={id} className="flex items-center gap-1.5 text-sm">
          {current === undefined ? entry.loop.stream : shown(current)}
        </p>
      )}
      <Problems messages={messagesAt(problems, "trigger")} />
    </div>
  );
};

type TriggerLabelsProps = { readonly entry: ShownLoop };

/** The labels a loop starts on and skips, as the canvas's label lists. */
export const TriggerLabels = ({ entry }: TriggerLabelsProps) => {
  const { declared, edit } = useFlow();
  const loop = entry.loop;
  const choices = labelChoices(declared, loop.label, loop.without);
  return (
    <>
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium">{copy.startsOn}</span>
        <LabelList
          labels={loop.label}
          choices={choices}
          choose={flowCopy.panel.chooseStart}
          stop={flowCopy.panel.stopStarting}
          removable={canRemoveStartLabel(loop)}
          onChange={(label, present) =>
            edit(loop.name, labelEdit({ kind: "trigger", key: "label" }, label, present))
          }
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium">{copy.skips}</span>
        <LabelList
          labels={loop.without}
          choices={choices}
          choose={flowCopy.panel.chooseSkip}
          stop={flowCopy.panel.stopSkipping}
          onChange={(label, present) =>
            edit(loop.name, labelEdit({ kind: "trigger", key: "without" }, label, present))
          }
        />
      </div>
    </>
  );
};

/** The trigger's `if` condition, with the payload fields of its stream. */
export const ConditionField = ({ entry, problems }: TriggerProps) => {
  const { editable, setField } = useFlow();
  const stream = useStream(entry.loop.stream);
  const label = copy.condition(entry.loop.label.length > 0);
  const condition = stringValue(fieldValue(entry.value, "trigger.if"));
  if (!editable)
    return (
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium">{label}</span>
        {condition === "" ? (
          <p className="text-sm text-muted-foreground">{flowCopy.none}</p>
        ) : (
          <code className="font-mono text-xs whitespace-pre-wrap wrap-anywhere">{condition}</code>
        )}
      </div>
    );
  return (
    <ExpressionField
      value={entry.value}
      problems={problems}
      onChange={(value) => {
        const text = stringValue(fieldValue(value, "trigger.if"));
        setField(entry.loop.name, "trigger.if", text.trim() === "" ? undefined : text);
      }}
      path="trigger.if"
      label={label}
      environment={stream?.environment}
    />
  );
};
