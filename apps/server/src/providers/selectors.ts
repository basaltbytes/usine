import type { ProviderTarget } from "@usine/api/providers";
import type { ProviderSelectors } from "@usine/core/agent/provider";
import { Option } from "effect";

/** Returns the names that select `listed`, a provider of a destination, for `selectProvider`. */
export const listedSelectors = ({
  provider,
  id,
  accepts,
}: Pick<
  ProviderTarget["providers"][number],
  "provider" | "id" | "accepts"
>): ProviderSelectors => ({
  slot: provider,
  id,
  login: Option.fromNullOr(accepts.login),
});
