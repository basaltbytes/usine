import type { LoopName } from "@usine/core/loop";
import type { Schema } from "effect";
import { Checkbox } from "~/components/ui/checkbox";
import { NativeSelect } from "~/components/ui/native-select";
import { canWaitForCi } from "~/features/configuration/lib/flow/edits";
import { shortName } from "~/features/configuration/lib/flow/model";
import { stringValue } from "~/features/configuration/lib/forms";
import { flowCopy } from "~/features/configuration/strings";
import { objectValue } from "~/lib/configuration/json";
import { useFlow, type ShownLoop } from "~/features/configuration/components/loops/flow/context";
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

type CiFieldProps = {
  readonly entry: ShownLoop;
  /** The loops of the project, by name, that can fix CI. */
  readonly fixLoops: ReadonlyArray<LoopName>;
  readonly problems: ReadonlyArray<string>;
};

/**
 * Whether the loop waits for CI, and its fix loop and timeout. A loop that can't take a CI policy
 * says why, and can still turn off the one that it has.
 */
export const CiField = ({ entry, fixLoops, problems }: CiFieldProps) => {
  const { editable, setField } = useFlow();
  const { name } = entry.loop;
  const ci = ciOf(entry.value);
  const change = (next: Ci | null) =>
    setField(name, "ci", next === null ? { _tag: "None" } : { _tag: "Some", value: next });
  const fixLoop = fixLoops.includes(name) ? name : fixLoops[0];
  const refusal = !canWaitForCi(entry.loop)
    ? copy.noCiWithOutcomes
    : fixLoop === undefined
      ? copy.noFixLoop
      : null;
  // A fix loop that isn't a choice, such as one of another project, still shows as the value.
  const choices: ReadonlyArray<string> =
    ci === null || fixLoops.some((loop) => loop === ci.fixLoop)
      ? fixLoops
      : [ci.fixLoop, ...fixLoops];
  return (
    <div className="flex flex-col gap-2">
      {editable ? (
        <label className="flex cursor-pointer items-center gap-2 text-xs font-medium has-disabled:cursor-default">
          <Checkbox
            checked={ci !== null}
            disabled={ci === null && refusal !== null}
            onCheckedChange={(checked) =>
              change(checked && fixLoop !== undefined ? { fixLoop, timeoutSeconds: 1800 } : null)
            }
          />
          {copy.waitForCi}
        </label>
      ) : (
        <p className="text-xs font-medium">{ci === null ? copy.noWait : copy.waitForCi}</p>
      )}
      {editable && ci === null && refusal !== null && (
        <p className="text-xs text-muted-foreground">{refusal}</p>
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
                  onChange={(event) => change({ ...ci, fixLoop: event.target.value })}
                >
                  {choices.map((loop) => (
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
                  onChange={(minutes) => change({ ...ci, timeoutSeconds: minutes * 60 })}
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
      <Problems messages={problems} />
    </div>
  );
};
