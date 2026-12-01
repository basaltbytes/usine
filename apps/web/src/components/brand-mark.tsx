import { type BrandMark, MarkColor, type MarkDrawing } from "@usine/core/agent/mark";
import { Schema } from "effect";
import { useId } from "react";
import { cn } from "~/lib/utils";

type DrawingProps = {
  readonly drawing: MarkDrawing;
  /** Prefixes the IDs of the drawing's gradients, unique on the page. */
  readonly gradientId: string;
  readonly className: string;
};

const isColor = Schema.is(MarkColor);

/** Renders one drawing of a mark, in the colours its data gives, scaled to fill its box. */
const Drawing = ({ drawing, gradientId, className }: DrawingProps) => {
  const gradients = drawing.paths.flatMap(({ fill }, index) =>
    isColor(fill) ? [] : [{ id: `${gradientId}-${index}`, fill }],
  );
  return (
    <svg
      viewBox={drawing.viewBox.join(" ")}
      aria-hidden="true"
      focusable="false"
      className={cn("size-full", className)}
    >
      {gradients.length > 0 && (
        <defs>
          {gradients.map(({ id, fill }) => (
            <linearGradient
              key={id}
              id={id}
              gradientUnits="userSpaceOnUse"
              x1={fill.x1}
              y1={fill.y1}
              x2={fill.x2}
              y2={fill.y2}
            >
              {fill.stops.map(({ offset, color }) => (
                <stop key={`${offset}-${color}`} offset={offset} stopColor={color} />
              ))}
            </linearGradient>
          ))}
        </defs>
      )}
      {drawing.paths.map(({ d, fill, opacity, fillRule }, index) => (
        <path
          key={index}
          d={d}
          fill={isColor(fill) ? fill : `url(#${gradientId}-${index})`}
          fillOpacity={opacity}
          fillRule={fillRule}
        />
      ))}
    </svg>
  );
};

type BrandMarkIconProps = {
  readonly mark: BrandMark;
};

/**
 * Renders a vendor's mark in a 16 × 20 px box, in the vendor's colours: in the dark theme, its
 * drawing for dark backgrounds, or its light drawing on a light tile when the vendor publishes only
 * a dark colour. Hidden from assistive technology; the name beside it is the text.
 */
export const BrandMarkIcon = ({ mark }: BrandMarkIconProps) => {
  const id = useId();
  const { light, dark } = mark;
  const darkDrawing = dark === "light" || dark === "light-on-tile" ? null : dark;
  return (
    <span data-slot="brand-mark" aria-hidden="true" className="flex h-5 w-4 shrink-0">
      <Drawing
        drawing={light}
        gradientId={`${id}-light`}
        className={cn(
          darkDrawing !== null && "dark:hidden",
          dark === "light-on-tile" && "dark:rounded-sm dark:bg-mark-tile dark:p-0.5",
        )}
      />
      {darkDrawing !== null && (
        <Drawing drawing={darkDrawing} gradientId={`${id}-dark`} className="hidden dark:block" />
      )}
    </span>
  );
};
