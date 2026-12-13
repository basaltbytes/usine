import { anthropic, openai } from "../src/agent/provider/catalog.ts";

/** Distinct keys and upstream overrides make a lookup in the wrong slot observable. */
export const credentialFixture = (base: string) => {
  const providers = [
    { provider: anthropic, key: "sk-ant-key", upstream: `${base}/anthropic` },
    { provider: openai, key: "sk-openai-key", upstream: `${base}/openai` },
  ] as const;
  return {
    providers,
    upstreams: Object.fromEntries(
      providers.map(({ provider, upstream }) => [provider.slot, upstream]),
    ),
  };
};
