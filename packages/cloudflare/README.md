# @usine/cloudflare

Cloudflare Worker and sandbox API contract for [usine](https://github.com/basaltbytes/usine). Each deployed Worker runs one container per attempt inside a Durable Object without direct internet access, forwarding GitHub, model provider, and allowlisted host traffic through Worker outbound handlers that inject credentials outside the container.

APIs in 0.x can change between minor releases.

## Installation

```sh
pnpm add @usine/cloudflare effect
# or
npm install @usine/cloudflare effect
```

Requires Node.js 22 or later and `effect` as a peer dependency. Deploying the Worker requires a Cloudflare account with Workers Paid and [Wrangler](https://developers.cloudflare.com/workers/wrangler/).

## Usage

### Worker deployment

The package includes `wrangler.jsonc` (pointing to `dist/worker.js`, `AttemptSandbox`, `SandboxRegistry`, and `./image/Dockerfile`). From `packages/cloudflare` in a built checkout, edit `name` and `ALLOWED_HOSTS` in `wrangler.jsonc`, configure your Cloudflare Access service token secrets, and deploy:

```sh
pnpm --filter @usine/cloudflare... build
cd packages/cloudflare
npx wrangler secret put ACCESS_CLIENT_ID
npx wrangler secret put ACCESS_CLIENT_SECRET
npx wrangler deploy
```

### Sandbox API client

Call the deployed Worker with Effect's `HttpApiClient` and the Cloudflare Access service token headers:

```ts
import { Effect } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import {
  ACCESS_CLIENT_ID_HEADER,
  ACCESS_CLIENT_SECRET_HEADER,
  SandboxApi,
} from "@usine/cloudflare";

export const checkWorkerHealth = (
  workerUrl: URL,
  clientId: string,
  clientSecret: string,
) =>
  Effect.gen(function* () {
    const client = yield* HttpApiClient.make(SandboxApi, {
      baseUrl: workerUrl,
      transformClient: HttpClient.mapRequest(
        HttpClientRequest.setHeaders({
          [ACCESS_CLIENT_ID_HEADER]: clientId,
          [ACCESS_CLIENT_SECRET_HEADER]: clientSecret,
        }),
      ),
    });
    return yield* client.health.health();
  });
```

## Exports

| Subpath | Description |
| --- | --- |
| `@usine/cloudflare` | `SandboxApi` Effect `HttpApi` definition, request and response schemas, typed errors, `SANDBOX_PROTOCOL`, `sandboxOwner`, `sandboxName`, Access header constants, and stream path helpers. |
| `@usine/cloudflare/harness` | Sandbox path constants (`SANDBOX_HOME`, `PROCESSES_DIRECTORY`, `DRAIN_MARKER`, `CONTAINER_CA`), `sandboxHost`, `PLACEHOLDER_CREDENTIAL`, and `harnessEnvironment`. |
| `@usine/cloudflare/stream` | WebSocket exec and attach stream message schemas (`ClientMessage`, `ServerMessage`, `AttachOffsets`), JSON codecs, and binary stdout/stderr frame helpers (`outputFrame`, `decodeOutputFrame`). |

## Documentation

- [Cloudflare sandboxes guide](https://docs.usine.dev/guides/cloudflare-sandboxes/)
- [Workers configuration reference](https://docs.usine.dev/reference/configuration/workers/)
- [Workers and gateway architecture](https://github.com/basaltbytes/usine/blob/main/docs/architecture/workers-and-gateway.mdx)

## Contributing

Run checks and tests for this package from the monorepo root:

```sh
pnpm install
pnpm exec turbo run check --filter=@usine/cloudflare
pnpm exec turbo run test --filter=@usine/cloudflare
```

Read [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) before opening a pull request, or report bugs on [GitHub Issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)
