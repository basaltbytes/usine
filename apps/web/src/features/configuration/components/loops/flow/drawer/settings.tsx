import type { LoopName } from "@usine/core/loop";
import type { Schema } from "effect";
import { Input } from "~/components/ui/input";
import { NativeSelect } from "~/components/ui/native-select";
import { useStream } from "~/lib/configuration/capabilities";
import { ItemModeField } from "~/features/configuration/components/forms/loop/item-mode";
import { ExpressionField } from "~/features/configuration/components/forms/loop/expression";
import { stringValue, type FormProblem } from "~/features/configuration/lib/forms";
import { flowCopy } from "~/features/configuration/strings";
import { objectValue } from "~/lib/configuration/json";
import {
  messagesAt,
  useFlow,
  type ShownLoop,
} from "~/features/configuration/components/loops/flow/context";
import { CiField } from "./ci";
import { Field } from "./field";
import { NumberField } from "./number";

const copy = flowCopy.drawer;

const approvalMode = (approval: string) =>
  approval === "none" || approval === "required" ? approval : "condition";

type SettingsFieldsProps = {
  readonly entry: ShownLoop;
  /** The loops of the project, by name, that can fix CI. */
  readonly fixLoops: ReadonlyArray<LoopName>;
  readonly problems: ReadonlyArray<FormProblem>;
};

/** Returns the form value of a check run name: `None` for a blank one. */
const checkValue = (text: string): Schema.Json =>
  text.trim() === "" ? { _tag: "None" } : { _tag: "Some", value: text };

/** Everything else a loop has: approval, CI, check run, cycles, permissions, priority. */
export const SettingsFields = ({ entry, fixLoops, problems }: SettingsFieldsProps) => {
  const { editable, setField } = useFlow();
  const name = entry.loop.name;
  const set = (path: string, next: Schema.Json | undefined) => setField(name, path, next);
  const value = entry.value;
  const approval = stringValue(value.approval);
  const mode = approvalMode(approval);
  const priority = objectValue(value.priority);
  const permissions = stringValue(value.permissions) === "read" ? "read" : "write";
  const check = objectValue(value.check);
  const checkName = check._tag === "Some" ? stringValue(check.value) : "";
  const stream = useStream(entry.loop.stream);
  return (
    <div className="grid gap-x-4 gap-y-5">
      <Field
        label={copy.approval}
        hint={copy.approvalHints[mode]}
        problems={mode === "condition" ? [] : messagesAt(problems, "approval")}
      >
        {(id) =>
          editable ? (
            <div className="flex flex-col gap-2">
              <NativeSelect
                id={id}
                variant="form"
                className="w-full [&_select]:w-full"
                value={mode}
                onChange={(event) =>
                  set("approval", event.target.value === "condition" ? "true" : event.target.value)
                }
              >
                <option value="none">{copy.approvals.none}</option>
                <option value="required">{copy.approvals.required}</option>
                <option value="condition">{copy.approvals.condition}</option>
              </NativeSelect>
              {mode === "condition" && (
                <ExpressionField
                  value={value}
                  problems={problems}
                  onChange={(next) => set("approval", stringValue(next.approval))}
                  path="approval"
                  label={copy.approvalCondition}
                  environment={stream?.environment}
                />
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-1 text-sm">
              <p id={id}>{copy.approvals[mode]}</p>
              {mode === "condition" && (
                <code className="font-mono text-xs whitespace-pre-wrap wrap-anywhere">
                  {approval}
                </code>
              )}
            </div>
          )
        }
      </Field>
      {(stream?.loopKeys.includes("ci") === true || objectValue(value.ci)._tag === "Some") && (
        <CiField entry={entry} fixLoops={fixLoops} problems={messagesAt(problems, "ci")} />
      )}
      <Field label={copy.cycles} hint={copy.cyclesHint} problems={messagesAt(problems, "cycles")}>
        {(id) =>
          editable ? (
            <NumberField
              id={id}
              min={1}
              value={Number(value.maxCycles ?? 3)}
              onChange={(cycles) => set("maxCycles", cycles)}
            />
          ) : (
            <p id={id} className="text-sm tabular-nums">
              {Number(value.maxCycles ?? 3)}
            </p>
          )
        }
      </Field>
      {stream?.subject === "item" && (
        <ItemModeField
          value={value.item}
          errors={messagesAt(problems, "item")}
          readOnly={!editable}
          onChange={(item) => set("item", item)}
        />
      )}
      <Field
        label={copy.permissions}
        hint={copy.permissionHints[permissions]}
        problems={messagesAt(problems, "permissions")}
      >
        {(id) =>
          editable ? (
            <NativeSelect
              id={id}
              variant="form"
              className="w-full [&_select]:w-full"
              value={permissions}
              onChange={(event) => set("permissions", event.target.value)}
            >
              <option value="write">{copy.permissionNames.write}</option>
              <option value="read">{copy.permissionNames.read}</option>
            </NativeSelect>
          ) : (
            <p id={id} className="text-sm">
              {copy.permissionNames[permissions]}
            </p>
          )
        }
      </Field>
      {stream?.loopKeys.includes("check") === true && (
        <Field label={copy.check} hint={copy.checkHint} problems={messagesAt(problems, "check")}>
          {(id) =>
            editable ? (
              <Input
                id={id}
                variant="code"
                value={checkName}
                placeholder="usine/walkthrough"
                onChange={(event) => set("check", checkValue(event.target.value))}
              />
            ) : (
              <p id={id} className="font-mono text-sm">
                {checkName === "" ? copy.noCheck : checkName}
              </p>
            )
          }
        </Field>
      )}
      {editable ? (
        <ExpressionField
          value={{ priority: priority._tag === "Some" ? String(priority.value) : "" }}
          problems={problems.map((problem) =>
            problem.path[0] === "priority" ? { ...problem, path: ["priority"] } : problem,
          )}
          onChange={(next) => {
            const typed = stringValue(next.priority);
            const text = typed.trim();
            set(
              "priority",
              text === ""
                ? { _tag: "None" }
                : { _tag: "Some", value: /^-?\d+$/u.test(text) ? Number(text) : typed },
            );
          }}
          path="priority"
          label={copy.priority}
          environment={stream?.environment}
          hint={copy.priorityHint}
          short
        />
      ) : (
        <Field label={copy.priority}>
          {(id) => (
            <p id={id} className="font-mono text-sm">
              {priority._tag === "Some" ? String(priority.value) : "0"}
            </p>
          )}
        </Field>
      )}
    </div>
  );
};
