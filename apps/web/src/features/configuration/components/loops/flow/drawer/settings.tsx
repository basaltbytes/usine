import type { Schema } from "effect";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { NativeSelect } from "~/components/ui/native-select";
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
 * Turns waiting for CI on or off; a loop that waits must declare what it changes when CI passes.
 * Turning it on gives the loop the change that `stored`, the loop as the page read it, declares.
 */
const setCi = (
  value: Schema.JsonObject,
  set: SetField,
  ci: Ci | null,
  stored: Schema.JsonObject,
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
  if (declared.onGreen !== undefined) return;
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

/** Everything else a loop has: approval, CI, cycles, permissions, step, priority. */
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
  const stream = entry.loop.stream;
  return (
    <div className="grid gap-x-4 gap-y-5">
      <Field
        label={copy.approval}
        hint={mode === "condition" ? undefined : copy.approvalHint}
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
                  stream={stream}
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
                setCi(value, set, checked ? { fixLoop: name, timeoutSeconds: 1800 } : null, stored)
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
                    onChange={(event) =>
                      setCi(value, set, { ...ci, fixLoop: event.target.value }, stored)
                    }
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
                    onChange={(minutes) =>
                      setCi(value, set, { ...ci, timeoutSeconds: minutes * 60 }, stored)
                    }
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
      <Field label={copy.step} hint={copy.stepHint} problems={messagesAt(problems, "step")}>
        {(id) =>
          editable ? (
            <Input
              id={id}
              value={stringValue(value.step)}
              spellCheck={false}
              autoComplete="off"
              variant="code"
              onChange={(event) => set("step", event.target.value)}
            />
          ) : (
            <p id={id} className="font-mono text-sm">
              {stringValue(value.step)}
            </p>
          )
        }
      </Field>
      <Field
        label={copy.priority}
        hint={copy.priorityHint}
        problems={messagesAt(problems, "priority")}
      >
        {(id) =>
          editable ? (
            <Input
              id={id}
              value={priority._tag === "Some" ? String(priority.value) : ""}
              spellCheck={false}
              autoComplete="off"
              placeholder={copy.priorityPlaceholder}
              variant="code"
              onChange={(event) => {
                const text = event.target.value.trim();
                set(
                  "priority",
                  text === ""
                    ? { _tag: "None" }
                    : {
                        _tag: "Some",
                        value: /^-?\d+$/u.test(text) ? Number(text) : event.target.value,
                      },
                );
              }}
            />
          ) : (
            <p id={id} className="font-mono text-sm">
              {priority._tag === "Some" ? String(priority.value) : "0"}
            </p>
          )
        }
      </Field>
    </div>
  );
};
