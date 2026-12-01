import { BrandMark, MarkPath } from "@usine/core/agent/mark";

/** The paths of Pi's badge, which both colours share. */
const BADGE = [
  "M420 280H280V140H0V0H420V280Z",
  "M560 560H420V280H560V560Z",
  "M140 560H0V140H140V280H280V420H140V560Z",
] as const;

/**
 * Pi's badge, in `#111111`, and in `#f6f6f6` for dark backgrounds.
 *
 * Source: https://pi.dev/favicon.svg, the "Badge" of the press kit at https://pi.dev/press-kit,
 * with the dark colour from its `prefers-color-scheme: dark` rule, copied on 2026-12-01.
 */
export const piMark = BrandMark.make({
  light: {
    viewBox: [0, 0, 560, 560],
    paths: [
      MarkPath.make({ d: BADGE[0], fill: "#111111" }),
      MarkPath.make({ d: BADGE[1], fill: "#111111" }),
      MarkPath.make({ d: BADGE[2], fill: "#111111" }),
    ],
  },
  dark: {
    viewBox: [0, 0, 560, 560],
    paths: [
      MarkPath.make({ d: BADGE[0], fill: "#f6f6f6" }),
      MarkPath.make({ d: BADGE[1], fill: "#f6f6f6" }),
      MarkPath.make({ d: BADGE[2], fill: "#f6f6f6" }),
    ],
  },
});
