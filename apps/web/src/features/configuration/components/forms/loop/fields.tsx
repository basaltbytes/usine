import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { LOOP_PERMISSIONS, LoopName } from "@usine/core/loop";
import { ErrorAlert } from "~/components/error-alert";
import { Button } from "~/components/ui/button";
import { Label } from "~/components/ui/label";
import { NativeSelect } from "~/components/ui/native-select";
import { PromptMarkdown } from "~/features/configuration/components/prompt";
import { stringValue, withField, type FormFieldsProps } from "~/features/configuration/lib/forms";
import { objectValue } from "~/lib/configuration/json";
import { streamNamed, useStreams } from "~/lib/configuration/capabilities";
import { streamLabel } from "~/lib/strings";
import { loopCheckQuery } from "~/features/configuration/queries";
import { loopFormCopy, projectCopy, workerTargetsCopy } from "~/features/configuration/strings";
import { configurationQuery } from "~/lib/configuration/queries";
import { Fields, type FieldDefinition } from "~/features/configuration/components/forms/fields";
import { WorkersField } from "~/features/configuration/components/forms/workers-field";
import { ExpressionField } from "./expression";
import { SelectorFields } from "./selector";
import { ItemModeField } from "./item-mode";
import { LoopPreview } from "./preview";
import { TriggerLabelFields } from "./trigger-labels";
import type { StreamView } from "@usine/api/configuration";
import { Schema } from "effect";

/**
 * Returns `trigger` moved to stream `to`: without the settings of `from` and with the defaults of
 * `to`, without labels on a stream whose items carry none, without `backfill` on a stream without
 * items, and with the condition `true` on a stream that requires one.
 */
const switchedTrigger = (
  trigger: Schema.JsonObject,
  from: StreamView | undefined,
  to: StreamView | undefined,
): Schema.JsonObject => {
  const dropped = new Set([
    ...(from?.settingFields.map(({ key }) => key) ?? []),
    ...(to?.labels === false ? ["label", "without"] : []),
    ...(to?.subject === "none" ? ["backfill"] : []),
  ]);
  // A later entry wins, so a condition that the trigger has replaces `true`.
  return Object.fromEntries([
    ...(to?.condition === "required" ? [["if", "true"] as const] : []),
    ...Object.entries(trigger).filter(([key]) => !dropped.has(key)),
    ...(to?.settingFields.map(({ key, default: value }) => [key, value] as const) ?? []),
  ]);
};

type LoopFieldsProps = FormFieldsProps & { readonly name: string };
export const LoopFields = ({ name, ...fields }: LoopFieldsProps) => {
  const approvalId = useId();
  const approval = stringValue(fields.value.approval);
  const conditionalApproval = approval !== "none" && approval !== "required";
  const configuration = useQuery(configurationQuery());
  const project = configuration.data?.projects.find((project) => name.startsWith(`${project.id}/`));
  const repositories =
    configuration.data?.repositories.filter((repository) => project?.includes(repository.name)) ??
    [];
  const [checkedValue, setCheckedValue] = useState(fields.value);
  const [preview, setPreview] = useState<typeof fields.value>();
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Debounce validation requests to the server with a browser timer.
  useEffect(() => {
    const timer = setTimeout(() => setCheckedValue(fields.value), 350);
    return () => clearTimeout(timer);
  }, [fields.value]);
  const check = useQuery(loopCheckQuery({ name: LoopName.make(name), value: checkedValue }));
  const checking = checkedValue !== fields.value || check.isFetching;
  const problems = [...fields.problems, ...(checking ? [] : (check.data?.problems ?? []))];
  const props = { ...fields, problems };
  const streams = useStreams();
  const trigger = objectValue(fields.value.trigger);
  const stream = streamNamed(streams, stringValue(trigger.on));
  const environment = stream?.environment;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {configuration.isError && <ErrorAlert message={configuration.error.message} />}
      <p>
        <span className="text-muted-foreground">{projectCopy.project}: </span>
        {project?.name ?? name.split("/")[0]}
      </p>
      <Fields
        {...props}
        onChange={(value) => {
          const next = objectValue(value.trigger);
          if (next.on !== trigger.on) {
            const to = streamNamed(streams, stringValue(next.on));
            const switched = {
              ...(to?.subject === "none" ? withField(value, "item", undefined) : value),
              trigger: switchedTrigger(next, stream, to),
            };
            // Only a loop on a stream that lists `check` posts a check run, and the field hides on
            // any other one.
            fields.onChange(
              to?.loopKeys.includes("check") === true
                ? switched
                : withField(switched, "check", { _tag: "None" }),
            );
          } else fields.onChange(value);
        }}
        definitions={[
          {
            path: "trigger.on",
            label: loopFormCopy.stream,
            labeledOptions: streams.map((option) => ({
              value: option.name,
              label: streamLabel(option),
            })),
          },
          ...(stream?.settingFields ?? []).map(({ key, label, default: value }): FieldDefinition =>
            Schema.is(Schema.Finite)(value)
              ? { path: `trigger.${key}`, label, kind: "number" }
              : { path: `trigger.${key}`, label },
          ),
        ]}
      />
      {stream?.subject === "item" && (
        <ItemModeField
          value={fields.value.item}
          errors={problems.filter(({ path }) => path[0] === "item").map(({ message }) => message)}
          readOnly={false}
          onChange={(item) => fields.onChange({ ...fields.value, item })}
        />
      )}
      {stream?.labels === true && <TriggerLabelFields {...props} labels={project?.labels ?? []} />}
      <ExpressionField
        {...props}
        onChange={(value) => {
          // A trigger whose stream doesn't require a condition has none when it's blank.
          const condition = stringValue(objectValue(value.trigger).if);
          fields.onChange(
            stream?.condition !== "required" && condition.trim() === ""
              ? withField(value, "trigger.if", undefined)
              : value,
          );
        }}
        path="trigger.if"
        label={loopFormCopy.condition}
        environment={environment}
      />
      <ExpressionField
        {...props}
        value={{
          ...fields.value,
          priority: String(objectValue(fields.value.priority).value ?? ""),
        }}
        onChange={(value) => {
          const text = stringValue(value.priority);
          fields.onChange({
            ...fields.value,
            priority: text.trim() === "" ? { _tag: "None" } : { _tag: "Some", value: text },
          });
        }}
        problems={problems.map((problem) =>
          problem.path[0] === "priority" ? { ...problem, path: ["priority"] } : problem,
        )}
        path="priority"
        label={loopFormCopy.priority}
        environment={environment}
      />
      <p className="text-xs text-muted-foreground">{loopFormCopy.priorityHint}</p>
      <SelectorFields
        {...props}
        repositories={repositories.map(({ name }) => name)}
        tags={[...new Set(repositories.flatMap(({ tags }) => tags))]}
      />
      <div className="flex min-w-0 flex-col gap-2">
        <Label htmlFor={approvalId}>{loopFormCopy.approval}</Label>
        <NativeSelect
          id={approvalId}
          value={conditionalApproval ? "condition" : approval}
          onChange={(event) =>
            fields.onChange({
              ...fields.value,
              approval: event.target.value === "condition" ? "true" : event.target.value,
            })
          }
        >
          <option value="none">{loopFormCopy.approvalNone}</option>
          <option value="required">{loopFormCopy.approvalRequired}</option>
          <option value="condition">{loopFormCopy.approvalConditional}</option>
        </NativeSelect>
      </div>
      {conditionalApproval && (
        <ExpressionField
          {...props}
          path="approval"
          label={loopFormCopy.approvalCondition}
          environment={environment}
        />
      )}
      <p className="text-xs text-muted-foreground">{loopFormCopy.approvalHint}</p>
      <Fields
        {...props}
        definitions={[
          { path: "step", label: loopFormCopy.step },
          {
            path: "agent",
            label: loopFormCopy.agent,
            options: configuration.data?.agents.map(({ name }) => name) ?? [],
          },
          { path: "maxCycles", label: loopFormCopy.cycles, kind: "number" },
          { path: "permissions", label: loopFormCopy.permissions, options: LOOP_PERMISSIONS },
        ]}
      />
      <WorkersField
        {...props}
        workers={configuration.data?.workers.map(({ name }) => name) ?? []}
        hint={workerTargetsCopy.loopHint}
      />
      {stream?.loopKeys.includes("check") === true && (
        <Fields
          {...props}
          value={{
            ...fields.value,
            check: stringValue(objectValue(fields.value.check).value),
          }}
          onChange={(value) => {
            const text = stringValue(value.check);
            fields.onChange({
              ...fields.value,
              check: text.trim() === "" ? { _tag: "None" } : { _tag: "Some", value: text },
            });
          }}
          problems={problems.map((problem) =>
            problem.path[0] === "check" ? { ...problem, path: ["check"] } : problem,
          )}
          definitions={[{ path: "check", label: loopFormCopy.check }]}
        />
      )}
      {stream?.loopKeys.includes("check") === true && (
        <p className="text-xs text-muted-foreground">{loopFormCopy.checkHint}</p>
      )}
      <ExpressionField
        {...props}
        path="body"
        label={loopFormCopy.prompt}
        environment={environment}
      />
      <div className="min-w-0 wrap-anywhere">
        <PromptMarkdown template={stringValue(fields.value.body)} />
      </div>
      {check.isError && <ErrorAlert message={check.error.message} />}
      <p role="status" className="text-xs text-muted-foreground">
        {checking
          ? loopFormCopy.checking
          : check.data?.problems.length === 0
            ? loopFormCopy.checked
            : null}
      </p>
      <Button
        type="button"
        variant="outline"
        className="self-start"
        disabled={checking || check.isError || problems.length > 0}
        onClick={() => setPreview(fields.value)}
      >
        {loopFormCopy.preview}
      </Button>
      <p className="text-xs text-muted-foreground">{loopFormCopy.paused}</p>
      {preview === fields.value && (
        <LoopPreview key={JSON.stringify(preview)} name={LoopName.make(name)} value={preview} />
      )}
    </div>
  );
};
