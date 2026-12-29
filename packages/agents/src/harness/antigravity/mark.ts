import { BrandMark, MarkPath } from "@usine/core/agent/mark";

/**
 * The Antigravity A-arch path in a 24x24 view box (absolute cubic curves converted from the
 * official mark silhouette).
 */
const ANTIGRAVITY_ARCH =
  "M21.751 22.607C23.091 23.612 25.101 22.942 23.259 21.099C17.73 15.74 18.904 1 12.037 1C5.17 1 6.342 15.74 0.815 21.1C-1.195 23.109 0.982 23.611 2.322 22.606C7.514 19.089 7.179 12.892 12.037 12.892C16.894 12.892 16.559 19.089 21.751 22.607Z";

/**
 * The Google Antigravity mark, swept across Google's four brand colours (green, yellow, red,
 * blue), with deeper stops on light backgrounds so every stop clears 3:1 contrast.
 *
 * Source: Google Antigravity icon silhouette (`antigravity.google` / `@lobehub/icons-static-svg`
 * `antigravity.svg` & `antigravity-color.svg`), copied on 2026-12-29 and normalized to absolute
 * SVG path commands.
 */
export const antigravityMark = BrandMark.make({
  light: {
    viewBox: [0, 0, 24, 24],
    paths: [
      MarkPath.make({
        d: ANTIGRAVITY_ARCH,
        fill: {
          x1: 2,
          y1: 12,
          x2: 22,
          y2: 12,
          stops: [
            { offset: 0, color: "#0B8043" },
            { offset: 0.33, color: "#B06000" },
            { offset: 0.66, color: "#C5221F" },
            { offset: 1, color: "#1A73E8" },
          ],
        },
      }),
    ],
  },
  dark: {
    viewBox: [0, 0, 24, 24],
    paths: [
      MarkPath.make({
        d: ANTIGRAVITY_ARCH,
        fill: {
          x1: 2,
          y1: 12,
          x2: 22,
          y2: 12,
          stops: [
            { offset: 0, color: "#00B95C" },
            { offset: 0.33, color: "#FBBC04" },
            { offset: 0.66, color: "#FC413D" },
            { offset: 1, color: "#3186FF" },
          ],
        },
      }),
    ],
  },
});
