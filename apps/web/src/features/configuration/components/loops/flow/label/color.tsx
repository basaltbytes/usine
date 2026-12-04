import { EyedropperIcon } from "@phosphor-icons/react";
import { TextTooltip } from "~/components/text-tooltip";
import { FieldError, FieldLegend, FieldSet } from "~/components/ui/field";
import { defaultLabelColor } from "~/features/configuration/lib/flow/label/drafts";
import { flowCopy } from "~/features/configuration/strings";
import { cn } from "~/lib/utils";

const copy = flowCopy.label;

/** GitHub's default label colors. */
const swatches = [
  "b60205",
  "d93f0b",
  "fbca04",
  "0e8a16",
  "006b75",
  "1d76db",
  "0052cc",
  "5319e7",
  "e99695",
  "f9d0c4",
  "fef2c0",
  "c2e0c6",
  "bfdadc",
  "c5def5",
  "bfd4f2",
  "d4c5f9",
] as const;

const swatchClass =
  "size-5 cursor-pointer rounded-sm outline-none transition-shadow duration-100 hover:ring-2 hover:ring-foreground/30 hover:ring-inset focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-50 aria-pressed:ring-2 aria-pressed:ring-foreground aria-pressed:ring-inset pointer-coarse:size-10";

type ColorFieldProps = {
  readonly value: string | null;
  readonly onChange: (color: string | null) => void;
  readonly problem: string | null;
  readonly disabled?: boolean;
};

/** A label's color: none, which lets GitHub pick one, a color from the system picker, or a GitHub swatch. */
export const ColorField = ({ value, onChange, problem, disabled = false }: ColorFieldProps) => {
  const custom = value !== null && !swatches.some((swatch) => swatch === value.toLowerCase());
  return (
    <FieldSet disabled={disabled}>
      <FieldLegend variant="label">{copy.color}</FieldLegend>
      <div className="grid grid-cols-9 gap-1 self-start">
        <TextTooltip text={copy.noColor}>
          <button
            type="button"
            aria-label={copy.noColor}
            aria-pressed={value === null}
            className={cn(swatchClass, "row-start-1 overflow-hidden bg-white")}
            onClick={() => onChange(null)}
          >
            <svg aria-hidden viewBox="0 0 20 20" className="size-full stroke-destructive stroke-2">
              <line x1="0" y1="20" x2="20" y2="0" />
            </svg>
          </button>
        </TextTooltip>
        <TextTooltip text={copy.customColor}>
          <label
            data-pressed={custom}
            style={{ "--swatch": custom ? `#${value}` : undefined }}
            className={cn(
              swatchClass,
              "relative row-start-2 flex items-center justify-center bg-muted text-foreground has-focus-visible:ring-2 has-focus-visible:ring-ring/70 has-focus-visible:ring-inset has-disabled:cursor-not-allowed has-disabled:opacity-50 data-[pressed=true]:bg-(--swatch) data-[pressed=true]:text-white data-[pressed=true]:ring-2 data-[pressed=true]:ring-foreground data-[pressed=true]:ring-inset",
            )}
          >
            <EyedropperIcon aria-hidden className="size-3" />
            <input
              type="color"
              aria-label={copy.customColor}
              aria-invalid={problem !== null}
              className="absolute inset-0 size-full cursor-pointer opacity-0"
              value={`#${value !== null && value.length === 6 ? value : defaultLabelColor}`}
              onChange={(event) => onChange(event.target.value.replace(/^#/u, "").toLowerCase())}
            />
          </label>
        </TextTooltip>
        {swatches.map((swatch) => (
          <button
            key={swatch}
            type="button"
            aria-label={copy.swatch(swatch)}
            aria-pressed={value?.toLowerCase() === swatch}
            style={{ "--swatch": `#${swatch}` }}
            className={cn(swatchClass, "bg-(--swatch)")}
            onClick={() => onChange(swatch)}
          />
        ))}
      </div>
      {problem !== null && <FieldError>{problem}</FieldError>}
    </FieldSet>
  );
};
