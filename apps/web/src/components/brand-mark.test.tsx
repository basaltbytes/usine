import { type BrandMark, MarkPath } from "@usine/core/agent/mark";
import { renderToStaticMarkup } from "react-dom/server";
import { assert, describe, it } from "vitest";
import { BrandMarkIcon } from "~/components/brand-mark";

/** A drawing of one square in `fill`, which only these tests define. */
const square = (fill: MarkPath["fill"]) => ({
  viewBox: [0, 0, 24, 24] as const,
  paths: [MarkPath.make({ d: "M0 0H24V24H0Z", fill })] as const,
});

const render = (mark: BrandMark) => renderToStaticMarkup(<BrandMarkIcon mark={mark} />);

/** Returns the `class` of each `<svg>` in `markup`. */
const svgClasses = (markup: string) =>
  [...markup.matchAll(/<svg[^>]* class="([^"]*)"/gu)].map(([, classes]) => classes);

describe("BrandMarkIcon", () => {
  it("draws a mark with a dark drawing twice, one for each theme, hidden from assistive technology", () => {
    const markup = render({ light: square("#111111"), dark: square("#F6F6F6") });
    assert.deepStrictEqual(svgClasses(markup), [
      "size-full dark:hidden",
      "size-full hidden dark:block",
    ]);
    assert.include(markup, 'fill="#111111"');
    assert.include(markup, 'fill="#F6F6F6"');
    assert.match(
      markup,
      /^<span data-slot="brand-mark" aria-hidden="true" class="flex h-5 w-4 shrink-0">/u,
    );
    assert.strictEqual(markup.split('focusable="false"').length - 1, 2);
  });

  it("draws a mark that the vendor uses on dark backgrounds too once", () => {
    assert.deepStrictEqual(svgClasses(render({ light: square("#D97757"), dark: "light" })), [
      "size-full",
    ]);
  });

  it("draws a mark with only a dark colour on a light tile in the dark theme", () => {
    assert.deepStrictEqual(
      svgClasses(render({ light: square("#1F1F1F"), dark: "light-on-tile" })),
      ["size-full dark:rounded-sm dark:bg-mark-tile dark:p-0.5"],
    );
  });

  it("draws each path's opacity and fill rule", () => {
    const markup = render({
      light: {
        viewBox: [0, 0, 240, 300],
        paths: [
          MarkPath.make({ d: "M0 0H24V24H0Z", fill: "#1F1F1F", opacity: 0.2, fillRule: "evenodd" }),
        ],
      },
      dark: "light",
    });
    assert.include(markup, 'viewBox="0 0 240 300"');
    assert.include(markup, 'fill-opacity="0.2"');
    assert.include(markup, 'fill-rule="evenodd"');
  });

  it("gives each drawn gradient its own ID, so two marks on a page don't share one", () => {
    const gradient = square({
      x1: 12,
      y1: 3,
      x2: 12,
      y2: 21,
      stops: [
        { offset: 0, color: "#B1A7FF" },
        { offset: 1, color: "#3941FF" },
      ],
    });
    const markup = renderToStaticMarkup(
      <>
        <BrandMarkIcon mark={{ light: gradient, dark: "light" }} />
        <BrandMarkIcon mark={{ light: gradient, dark: "light" }} />
      </>,
    );
    const ids = [...markup.matchAll(/<linearGradient[^>]* id="([^"]+)"/gu)].map(([, id]) => id);
    const references = [...markup.matchAll(/fill="url\(#([^)]+)\)"/gu)].map(([, id]) => id);
    assert.lengthOf(ids, 2);
    assert.notStrictEqual(ids[0], ids[1]);
    assert.deepStrictEqual(references, ids);
    assert.include(markup, 'gradientUnits="userSpaceOnUse"');
    assert.include(markup, 'stop-color="#3941FF"');
  });
});
