# @usine/gateway

Credential-injecting reverse proxy, egress allowlist forward proxy, and admin API in front of [usine](https://github.com/basaltbytes/usine) worker VMs. Worker VMs connect to GitHub and configured LLM providers through the gateway using short-lived caller tokens, keeping GitHub installation tokens, API keys, and subscription logins off the worker host.

This package is on 0.x; APIs can change between minor releases.

## Installation

Requires Node.js 22 or newer and `effect` as a peer dependency.

```sh
npm install @usine/gateway effect
# or
pnpm add @usine/gateway effect
```

Installing `@usine/gateway` provides the `usine-gateway` executable.

## Usage

Run the gateway daemon from environment variables and reload the egress allowlist and LLM providers on `SIGHUP`:

```sh
USINE_GATEWAY_DOMAIN=gw.example.net \
USINE_GATEWAY_ADMIN_TOKEN="$(openssl rand -hex 32)" \
USINE_GATEWAY_CALLER_KEY="$(openssl rand -hex 32)" \
npx usine-gateway
```

To embed the same Node servers in an Effect application:

```ts
import { NodeCrypto, NodeRuntime, NodeServices } from "@effect/platform-node";
import { gatewayFromEnvironment } from "@usine/gateway/node";
import { Effect, Layer } from "effect";

NodeRuntime.runMain(
  Layer.launch(gatewayFromEnvironment).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
  ),
);
```

## Exports

| Subpath / Binary | Description |
| --- | --- |
| `@usine/gateway` | Platform-free core: `GatewayProxy`, `adminRoutes`, `Attachments`, `CallerTokens`, `ChatGptLogins`, `GatewaySettings`, `SettingsInForce`, `gatewayServices`, and `parseEgressAllowlist`. |
| `@usine/gateway/admin` | `GatewayAdminApi` HTTP contract and schemas (`AttachRequest`, `Attached`, `Detached`, `AttachmentList`, `LlmProviderList`, `ServedSlot`, `GATEWAY_TOKEN_HEADER`). |
| `@usine/gateway/credentials` | Managed provider credential schemas (`ProviderCredential`, `StaticKey`, `LoginSecret`, `ProviderConnections`) and the `ProviderCredentials` store. |
| `@usine/gateway/llm` | LLM upstream routing, header injection (`staticCredentialHeaders`, `chatGptHeaders`), credential records (`ApiKey`, `AnthropicSubscriptionToken`, `ChatGptLogin`), and ChatGPT token refresh helpers. |
| `@usine/gateway/node` | Node runtime servers (`gatewayLayer`, `gatewayFromEnvironment`, `GatewayAddresses`, `GatewayReload`, `settingsFromEnvironment`, `listenersFromEnvironment`). |
| `usine-gateway` | Executable that configures the reverse proxy, forward proxy, and admin API from environment variables and files. |

## Documentation

- [Configure a gateway](https://docs.usine.dev/guides/configure-a-gateway/)
- [Connect Boat to a gateway](https://docs.usine.dev/guides/connect-boat-to-a-gateway/)
- [Workers configuration reference](https://docs.usine.dev/reference/configuration/workers/)
- [Workers and gateway architecture](https://github.com/basaltbytes/usine/blob/main/docs/architecture/workers-and-gateway.mdx)

## Contributing

From the [usine](https://github.com/basaltbytes/usine) monorepo root:

```sh
pnpm install
pnpm exec turbo run check --filter=@usine/gateway
pnpm exec turbo run test --filter=@usine/gateway
```

See [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) for guidelines and open issues at [basaltbytes/usine/issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)
