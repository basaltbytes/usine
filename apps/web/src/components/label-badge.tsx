import { TextTooltip } from "~/components/text-tooltip";
import type { LabelView } from "@usine/api/board";
import { Badge } from "~/components/ui/badge";

const channel = (hex: string, offset: number): number =>
  parseInt(hex.slice(offset, offset + 2), 16);

/** Returns the relative luminance of a six-digit hex color, from 0 (black) to 1 (white). */
export const luminance = (hex: string): number => {
  const linear = (value: number) => {
    const scaled = value / 255;
    return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  };
  return (
    0.2126 * linear(channel(hex, 0)) +
    0.7152 * linear(channel(hex, 2)) +
    0.0722 * linear(channel(hex, 4))
  );
};

/** Returns the dark-theme text color for a GitHub label; dark colors are lightened toward white, keeping the hue. */
export const labelTextColor = (hex: string): string => {
  const lift = Math.max(0, 0.55 - luminance(hex)) / 0.55;
  if (lift === 0) return `#${hex}`;
  const mix = (offset: number) =>
    Math.round(channel(hex, offset) + (255 - channel(hex, offset)) * lift * 0.7);
  return `rgb(${mix(0)} ${mix(2)} ${mix(4)})`;
};

type LabelBadgeProps = {
  readonly name: string;
  readonly label: Pick<LabelView, "name" | "color" | "description"> | undefined;
  readonly className?: string;
};

export const LabelBadge = ({ name, label, className }: LabelBadgeProps) => {
  return (
    <TextTooltip text={label?.description ?? undefined}>
      {label === undefined || label.color === null ? (
        <Badge variant="outline" className={className}>
          {name}
        </Badge>
      ) : (
        <Badge
          variant="label"
          className={className}
          style={{
            "--label-text": labelTextColor(label.color),
            "--label-border": `#${label.color}66`,
            "--label-fill": `#${label.color}1f`,
          }}
        >
          {name}
        </Badge>
      )}
    </TextTooltip>
  );
};
