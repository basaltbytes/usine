import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Option, Schema } from "effect";
import { BrandMark, type MarkLinearGradient } from "../src/agent/mark.ts";
import { modelProviders } from "../src/agent/provider/catalog.ts";

const decode = Schema.decodeUnknownExit(BrandMark);

/** Fields of an encoded path that a test replaces, valid or not. */
type PathFields = {
  readonly d?: string;
  readonly fill?: string | typeof MarkLinearGradient.Encoded;
  readonly opacity?: number;
};

/** Fields of an encoded drawing that a test replaces, valid or not. */
type DrawingFields = {
  readonly viewBox?: ReadonlyArray<number | string> | string;
  readonly paths?: ReadonlyArray<never>;
};

/** An encoded mark with one path, with `path` and `drawing` merged over the valid defaults. */
const mark = (path: PathFields = {}, drawing: DrawingFields = {}) => ({
  light: {
    viewBox: [0, 0, 24, 24],
    paths: [{ d: "M0 0H24V24H0Z", fill: "#1F1F1F", ...path }],
    ...drawing,
  },
  dark: "light",
});

describe("BrandMark", () => {
  it.effect("decodes a mark, with an opacity of 1 and the nonzero fill rule by default", () =>
    Effect.gen(function* () {
      const decoded = yield* Schema.decodeUnknownEffect(BrandMark)(mark());
      assert.deepStrictEqual(decoded.light.paths[0], {
        d: "M0 0H24V24H0Z",
        fill: "#1F1F1F",
        opacity: 1,
        fillRule: "nonzero",
      });
    }),
  );

  it("decodes a gradient fill, an exponent, and a dark drawing", () => {
    const drawing = {
      viewBox: [0, 0, 24, 24],
      paths: [{ d: "M1e1 0a4.5 4.5 0 000 4.5z", fill: "#FFFFFF", fillRule: "evenodd" }],
    };
    assert.isTrue(
      Exit.isSuccess(
        decode({
          light: {
            viewBox: [0, 0, 24, 24],
            paths: [
              {
                d: "M0 0H24V24H0Z",
                fill: {
                  x1: 12,
                  y1: 3,
                  x2: 12,
                  y2: 21,
                  stops: [
                    { offset: 0, color: "#B1A7FF" },
                    { offset: 1, color: "#3941FF" },
                  ],
                },
                opacity: 0.2,
              },
            ],
          },
          dark: drawing,
        }),
      ),
    );
  });

  it("refuses path data with characters outside path commands and numbers", () => {
    for (const d of ["M0 0<script>", 'M0 0"/><path d="', "M0 0;", "url(#a)", ""]) {
      assert.isTrue(Exit.isFailure(decode(mark({ d }))), d);
    }
  });

  it("refuses a view box that isn't four numbers with a positive size", () => {
    for (const viewBox of [
      [0, 0, 24],
      [0, 0, 24, 24, 1],
      ["0", 0, 24, 24],
      [0, 0, 0, 24],
      [0, 0, 24, 0],
      "0 0 24 24",
    ]) {
      assert.isTrue(Exit.isFailure(decode(mark({}, { viewBox }))), String(viewBox));
    }
  });

  it("refuses a colour that isn't #RRGGBB", () => {
    for (const fill of ["black", "#fff", "#1F1F1F80", "1F1F1F", "rgb(0,0,0)"]) {
      assert.isTrue(Exit.isFailure(decode(mark({ fill }))), fill);
    }
  });

  it("refuses an opacity or a gradient stop offset outside 0 to 1", () => {
    for (const opacity of [-0.1, 1.5]) {
      assert.isTrue(Exit.isFailure(decode(mark({ opacity }))), String(opacity));
    }
    for (const offset of [-0.1, 1.5]) {
      const fill = {
        x1: 0,
        y1: 0,
        x2: 0,
        y2: 24,
        stops: [{ offset, color: "#000000" }] as const,
      };
      assert.isTrue(Exit.isFailure(decode(mark({ fill }))), String(offset));
    }
  });

  it("refuses a drawing without paths and a dark value it doesn't know", () => {
    assert.isTrue(Exit.isFailure(decode(mark({}, { paths: [] }))));
    assert.isTrue(Exit.isFailure(decode({ ...mark(), dark: "inverted" })));
  });

  it.effect("gives every catalog provider a mark that encodes and decodes unchanged", () =>
    Effect.forEach(modelProviders.providers, (provider) =>
      Effect.gen(function* () {
        const providerMark = Option.getOrThrow(provider.mark);
        const encoded = yield* Schema.encodeEffect(BrandMark)(providerMark);
        const decoded = yield* Schema.decodeEffect(BrandMark)(encoded);
        assert.deepStrictEqual(decoded, providerMark);
      }),
    ),
  );
});
