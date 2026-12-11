import { assert, describe, it } from "@effect/vitest";
import { TokenBreakdown, UsdAmount } from "@usine/core/agent/session";
import { Option } from "effect";
import { openAiPrice } from "../src/openai-prices.ts";
import { supportedCodexVersions } from "../src/preflight/preflight.ts";

const tokens = (fields: Partial<ConstructorParameters<typeof TokenBreakdown>[0]>) =>
  TokenBreakdown.make({ input: 0, cachedInput: 0, cacheWrite: 0, output: 0, ...fields });

// The models with `visibility: "list"` in `codex-rs/models-manager/models.json` at each
// `rust-v<version>` tag of openai/codex, or for 0.177.1 in the catalog that the npm release's
// binary bundles. Hidden models have no price on OpenAI's pricing page. The 0.177.1 binary doesn't
// bundle gpt-6.3-astra, which its catalog for a ChatGPT login lists.
const codexCatalogs = {
  "0.177.1": [
    "gpt-6.3-astra",
    "gpt-6.2-sol",
    "gpt-6.2-astra",
    "gpt-6-astra",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.5",
  ],
  "0.164.0": [
    "gpt-6-astra",
    "gpt-6.1-sol",
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.5",
  ],
} satisfies Readonly<Record<string, ReadonlyArray<string>>>;

describe("OpenAI prices", () => {
  it("has rates for every model that a supported Codex CLI version lists", () => {
    assert.deepStrictEqual(Object.keys(codexCatalogs), [...supportedCodexVersions]);
    const unpriced = Object.values(codexCatalogs)
      .flat()
      .filter((model) => Option.isNone(openAiPrice(model, tokens({}))));
    assert.deepStrictEqual(unpriced, []);
  });

  for (const [name, model] of [
    ["GPT-6.3 Astra", "gpt-6.3-astra"],
    ["GPT-6.2 Astra", "gpt-6.2-astra"],
  ] as const) {
    it(`prices ${name} input, cache reads, cache writes, and output`, () => {
      for (const [kind, rate, longContextRate] of [
        ["input", 8, 16],
        ["cachedInput", 0.4, 0.8],
        ["cacheWrite", 10, 20],
        ["output", 40, 60],
      ] as const) {
        const turn = tokens({ [kind]: 1_000_000 });
        assert.deepStrictEqual(openAiPrice(model, turn), Option.some(UsdAmount.make(rate)));
        assert.deepStrictEqual(
          openAiPrice(model, turn, Option.some(turn)),
          Option.some(UsdAmount.make(longContextRate)),
        );
      }
    });
  }

  it("prices the tokens of requests above 272K input tokens at the long-context rates", () => {
    // A 400K-token turn: 300K input tokens read from the cache and 1K output tokens.
    const turn = tokens({ input: 99_000, cachedInput: 300_000, cacheWrite: 1_000, output: 1_000 });
    const standard = (99_000 * 2 + 300_000 * 0.1 + 1_000 * 2.5 + 1_000 * 10) / 1_000_000;
    const long = (99_000 * 4 + 300_000 * 0.2 + 1_000 * 5 + 1_000 * 15) / 1_000_000;
    const price = (longContext: Option.Option<TokenBreakdown>) =>
      Option.getOrThrow(openAiPrice("gpt-6.1-sol", turn, longContext));
    assert.closeTo(price(Option.none()), standard, 1e-12);
    assert.closeTo(price(Option.some(turn)), long, 1e-12);
    const earlier = tokens({ input: 20_000, output: 500 });
    assert.closeTo(
      Option.getOrThrow(
        openAiPrice(
          "gpt-6.1-sol",
          tokens({ input: 119_000, cachedInput: 300_000, cacheWrite: 1_000, output: 1_500 }),
          Option.some(turn),
        ),
      ),
      long + (20_000 * 2 + 500 * 10) / 1_000_000,
      1e-12,
      "earlier requests below the threshold keep the standard rates",
    );
    assert.closeTo(
      Option.getOrThrow(openAiPrice("gpt-5.2", earlier, Option.some(earlier))),
      (20_000 * 1.75 + 500 * 14) / 1_000_000,
      1e-12,
      "a model without long-context rates keeps its standard rates",
    );
  });

  it("prices each kind of token at its own rate per million tokens", () => {
    const price = (fields: Partial<ConstructorParameters<typeof TokenBreakdown>[0]>) =>
      Option.getOrThrow(openAiPrice("gpt-5.6-terra", tokens(fields)));
    assert.strictEqual(price({ input: 1_000_000 }), 2);
    assert.strictEqual(price({ cachedInput: 1_000_000 }), 0.2);
    assert.strictEqual(price({ cacheWrite: 1_000_000 }), 2.5);
    assert.strictEqual(price({ output: 1_000_000 }), 12);
    assert.closeTo(
      price({ input: 3_000, cachedInput: 200_000, cacheWrite: 1_000, output: 1_000 }),
      (3_000 * 2 + 200_000 * 0.2 + 1_000 * 2.5 + 1_000 * 12) / 1_000_000,
      1e-12,
    );
  });
});
