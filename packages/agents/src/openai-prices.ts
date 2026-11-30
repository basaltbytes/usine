import type { TokenBreakdown, UsdAmount } from "@usine/core/agent/session";
import { Option } from "effect";
import { codex } from "./harness/codex/descriptor.ts";

/**
 * Returns OpenAI's price for a Codex model, or None when its bundled table has no rates.
 * `longContext` is the part of `tokens` from requests above the long-context input threshold.
 */
export const openAiPrice = (
  model: string,
  tokens: TokenBreakdown,
  longContext: Option.Option<TokenBreakdown> = Option.none(),
): Option.Option<UsdAmount> => codex.price(model, tokens, longContext);
