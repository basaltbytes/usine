import { Effect, Schema } from "effect";

/** A `#RRGGBB` colour. */
export const MarkColor = Schema.String.check(
  Schema.isPattern(/^#[0-9A-Fa-f]{6}$/u, { message: "Expected a #RRGGBB colour" }),
);
export type MarkColor = typeof MarkColor.Type;

/** A fraction from 0 through 1, for an opacity or a gradient stop offset. */
const Fraction = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

/**
 * SVG path data. It accepts only path command letters, digits, signs, decimal points, exponents,
 * commas, and spaces, so it can't carry markup.
 */
export const MarkPathData = Schema.String.check(
  Schema.isPattern(/^[MmZzLlHhVvCcSsQqTtAaEe0-9+\-., ]+$/u, {
    message: "Expected SVG path data: path commands, numbers, commas, and spaces",
  }),
);
export type MarkPathData = typeof MarkPathData.Type;

/** A colour stop of a linear gradient. */
export const MarkGradientStop = Schema.Struct({
  offset: Fraction,
  color: MarkColor,
});
export type MarkGradientStop = typeof MarkGradientStop.Type;

/** A linear gradient between two points in the drawing's coordinates. */
export const MarkLinearGradient = Schema.Struct({
  x1: Schema.Finite,
  y1: Schema.Finite,
  x2: Schema.Finite,
  y2: Schema.Finite,
  stops: Schema.NonEmptyArray(MarkGradientStop),
});
export type MarkLinearGradient = typeof MarkLinearGradient.Type;

/** A filled path of a drawing. */
export const MarkPath = Schema.Struct({
  d: MarkPathData,
  fill: Schema.Union([MarkColor, MarkLinearGradient]),
  opacity: Fraction.pipe(
    Schema.withConstructorDefault(Effect.succeed(1)),
    Schema.withDecodingDefaultKey(Effect.succeed(1)),
  ),
  fillRule: Schema.Literals(["nonzero", "evenodd"]).pipe(
    Schema.withConstructorDefault(Effect.succeed("nonzero" as const)),
    Schema.withDecodingDefaultKey(Effect.succeed("nonzero" as const)),
  ),
});
export type MarkPath = typeof MarkPath.Type;

/** An SVG drawing: its `viewBox` (min x, min y, width, height) and its paths, in paint order. */
export const MarkDrawing = Schema.Struct({
  viewBox: Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite, Schema.Finite]).check(
    Schema.makeFilter(
      ([, , width, height]) =>
        (width > 0 && height > 0) || "Expected a view box with a positive width and height",
    ),
  ),
  paths: Schema.NonEmptyArray(MarkPath),
});
export type MarkDrawing = typeof MarkDrawing.Type;

/**
 * A vendor's mark, in the vendor's colours. `light` is the drawing for light backgrounds. `dark` is
 * the vendor's drawing for dark backgrounds; `"light"` when the vendor uses `light` on dark
 * backgrounds too; or `"light-on-tile"` when the vendor publishes only a single dark colour, which
 * a client draws on a light tile in a dark theme.
 */
export const BrandMark = Schema.Struct({
  light: MarkDrawing,
  dark: Schema.Union([MarkDrawing, Schema.Literals(["light", "light-on-tile"])]),
});
export type BrandMark = typeof BrandMark.Type;
