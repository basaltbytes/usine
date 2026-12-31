import type { Schema } from "effect";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { NativeSelect } from "~/components/ui/native-select";
import { useStream } from "~/lib/configuration/capabilities";
import { ItemModeField } from "~/features/configuration/components/forms/loop/item-mode";
import { ExpressionField } from "~/features/configuration/components/forms/loop/expression";
import { shortName } from "~/features/configuration/lib/flow/model";
import { stringValue, type FormProblem } from "~/features/configuration/lib/forms";
import { flowCopy } from "~/features/configuration/strings";
import { objectValue } from "~/lib/configuration/json";
import {
  messagesAt,
  useFlow,
  type ShownLoop,
} from "~/features/configuration/components/loops/flow/context";
import { Field, Problems } from "./field";
import { NumberField } from "./number";

const copy = flowCopy.drawer;

type Ci = { readonly fixLoop: string; readonly timeoutSeconds: number };

const ciOf = (value: Schema.JsonObject): Ci | null => {
  const ci = objectValue(value.ci);
  if (ci._tag !== "Some") return null;
  const inner = objectValue(ci.value);
  return {
    fixLoop: stringValue(inner.fixLoop),
    timeoutSeconds: Number(inner.timeoutSeconds ?? 1800),
  };
};

type SetField = (path: string, next: Schema.Json | undefined) => void;

/**
 * Turns waiting for CI on or off. A loop whose stream lets it declare `labels` (`labeled`) must then
 * declare what it changes when CI passes: turning it on gives the loop the change that `stored`, the
 * loop as the page read it, declares.
 */
const setCi = (
  value: Schema.JsonObject,
  set: SetField,
  ci: Ci | null,
  stored: Schema.JsonObject,
  labeled: boolean,
) => {
  const labels = objectValue(value.labels);
  const declared = labels._tag === "Some" ? objectValue(labels.value) : {};
  if (ci === null) {
    set("ci", { _tag: "None" });
    const { onGreen: _green, ...rest } = declared;
    set("labels", labels._tag === "Some" ? { _tag: "Some", value: rest } : labels);
    return;
  }
  set("ci", { _tag: "Some", value: { fixLoop: ci.fixLoop, timeoutSeconds: ci.timeoutSeconds } });
  if (!labeled || declared.onGreen !== undefined) return;
  const onGreen = objectValue(objectValue(stored.labels).value).onGreen ?? { add: [], remove: [] };
  set("labels", { _tag: "Some", value: { ...declared, onGreen } });
};

const approvalMode = (approval: string) =>
  approval === "none" || approval === "required" ? approval : "condition";

type SettingsFieldsProps = {
  readonly entry: ShownLoop;
  /** The loops of the project, by name, that can fix CI. */
  readonly loops: ReadonlyArray<string>;
  readonly problems: ReadonlyArray<FormProblem>;
};

/** Returns the form value of a check run name: `None` for a blank one. */
const checkValue = (text: string): Schema.Json =>
  text.trim() === "" ? { _tag: "None" } : { _tag: "Some", value: text };

/** Everything else a loop has: approval, CI, check run, cycles, permissions, priority. */
export const SettingsFields = ({ entry, loops, problems }: SettingsFieldsProps) => {
  const { editable, setField } = useFlow();
  const name = entry.loop.name;
  const set: SetField = (path, next) => setField(name, path, next);
  const value = entry.value;
  const stored = objectValue(entry.read.value);
  const approval = stringValue(value.approval);
  const mode = approvalMode(approval);
  const ci = ciOf(value);
  const priority = objectValue(value.priority);
  const permissions = stringValue(value.permissions) === "read" ? "read" : "write";
  const check = objectValue(value.check);
  const checkName = check._tag === "Some" ? stringValue(check.value) : "";
  const stream = useStream(entry.loop.stream);
  const labeled = stream?.loopKeys.includes("labels") === true;
  const changeCi = (next: Ci | null) => setCi(value, set, next, stored, labeled);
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
      <div className="flex flex-col gap-2">
        {editable ? (
          <label className="flex cursor-pointer items-center gap-2 text-xs font-medium">
            <Checkbox
              checked={ci !== null}
              onCheckedChange={(checked) =>
                changeCi(checked ? { fixLoop: name, timeoutSeconds: 1800 } : null)
              }
            />
            {copy.waitForCi}
          </label>
        ) : (
          <p className="text-xs font-medium">{ci === null ? copy.noWait : copy.waitForCi}</p>
        )}
        {ci !== null && (
          <div className="grid gap-3 pl-5.5 sm:grid-cols-2">
            <Field label={copy.fixLoop} hint={copy.fixLoopHint}>
              {(id) =>
                editable ? (
                  <NativeSelect
                    id={id}
                    variant="form"
                    className="w-full [&_select]:w-full"
                    value={ci.fixLoop}
                    onChange={(event) => changeCi({ ...ci, fixLoop: event.target.value })}
                  >
                    {loops.map((loop) => (
                      <option key={loop} value={loop}>
                        {shortName(loop)}
                      </option>
                    ))}
                  </NativeSelect>
                ) : (
                  <p id={id} className="font-mono text-sm">
                    {shortName(ci.fixLoop)}
                  </p>
                )
              }
            </Field>
            <Field label={copy.timeout} hint={copy.timeoutHint}>
              {(id) =>
                editable ? (
                  <NumberField
                    id={id}
                    min={1}
                    max={1440}
                    value={Math.round(ci.timeoutSeconds / 60)}
                    onChange={(minutes) => changeCi({ ...ci, timeoutSeconds: minutes * 60 })}
                  />
                ) : (
                  <p id={id} className="text-sm tabular-nums">
                    {Math.round(ci.timeoutSeconds / 60)}
                  </p>
                )
              }
            </Field>
          </div>
        )}
        <Problems messages={messagesAt(problems, "ci")} />
      </div>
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
