import { catalog } from "@usine/agents/harness";
import { ApiKeyCredential, ProviderGrant, SandboxCredentials } from "@usine/cloudflare";
import type { BrainSpec } from "@usine/core/agent/brain";
import { type DateTime, Option, type Redacted } from "effect";
import type { CloudflareWorkerAddress } from "./model.ts";

/** Returns the sandbox credentials of a running Attempt: `github` and every provider key of `address`. */
export const credentialsFor = (
  address: CloudflareWorkerAddress,
  github: Option.Option<Redacted.Redacted<string>>,
  issuedAt: DateTime.Utc,
) =>
  SandboxCredentials.make({
    issuedAt,
    github,
    providers: address.providers.map(({ provider, apiKey }) =>
      ProviderGrant.make({ provider, credential: ApiKeyCredential.make({ key: apiKey }) }),
    ),
  });

/**
 * Returns the credentials of a sandbox that runs no Attempt: a preflight's, or one that usine
 * keeps. Its outbound handlers refuse GitHub and every provider.
 */
export const noCredentials = (issuedAt: DateTime.Utc) =>
  SandboxCredentials.make({ issuedAt, github: Option.none(), providers: [] });

/**
 * Returns the credentials of a preflight sandbox whose harness lists the models of `brain`: only
 * the key of its model's provider. `None` if `address` has no key for it.
 */
export const listingCredentials = (
  address: CloudflareWorkerAddress,
  brain: BrainSpec,
  issuedAt: DateTime.Utc,
): Option.Option<SandboxCredentials> => {
  const { github, providers } = credentialsFor(address, Option.none(), issuedAt);
  const granted = providers.filter(({ provider }) =>
    Option.exists(catalog.modelProvider(brain), ({ id }) => id === provider),
  );
  return granted.length === 0
    ? Option.none()
    : Option.some(SandboxCredentials.make({ issuedAt, github, providers: granted }));
};
