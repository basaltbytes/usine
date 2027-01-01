# @usine/api

HTTP API contract for a [usine](https://github.com/basaltbytes/usine) server. It defines the Effect `HttpApi` groups, view schemas, wire errors, ICU message catalog, and OpenAPI 3.1 document shared by the server, web UI, CLI, and external clients.

The package imports only `@usine/core` and `effect`, with no Node.js or platform modules, so browser bundles can import it directly. APIs under 0.x can change between minor releases.

## Installation

Install `@usine/api` with its `effect` peer dependency. Requires Node.js 22 or later for Node runtimes and tooling.

```bash
npm install @usine/api effect
```

```bash
pnpm add @usine/api effect
```

## Usage

Build a typed HTTP client from `UsineApi` using Effect's `HttpApiClient`:

```ts
import { UsineApi } from "@usine/api";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";

const program = Effect.gen(function* () {
  const client = yield* HttpApiClient.make(UsineApi, {
    baseUrl: "http://127.0.0.1:7331",
  });

  const versions = yield* client.versions.read();
  console.log(versions.release, versions.api, versions.contract);
}).pipe(Effect.provide(FetchHttpClient.layer));

await Effect.runPromise(program);
```

Generate the OpenAPI 3.1 specification programmatically or import the prebuilt JSON artifact:

```ts
import { operatorOpenApi } from "@usine/api/openapi";
import spec from "@usine/api/openapi.json" with { type: "json" };

const generated = operatorOpenApi("0.1.0");
```

## Exports

`@usine/api` provides a root export alongside 37 subpath exports for API groups, view schemas, errors, and generated artifacts.

| Subpaths | Description |
| --- | --- |
| `.` | Top-level `UsineApi`, `AccountApi`, and `DocumentationApi` Effect `HttpApi` definitions. |
| `./openapi`, `./openapi.json` | `operatorOpenApi`, `PERMISSION_EXTENSION`, `STALE_ON_EXTENSION`, and the prebuilt OpenAPI 3.1 JSON document. |
| `./versions`, `./auth`, `./setup`, `./providers`, `./permissions` | `VersionsApi`, `ApiVersionHeader`, sign-in, setup, provider configuration contracts, and operation permission maps. |
| `./operator`, `./operations`, `./catalog` | `OperatorApi` endpoints, plugin and core operation endpoints, and the operation catalog. |
| `./overview`, `./board`, `./desk`, `./task`, `./run`, `./transcript`, `./session`, `./brain`, `./activity`, `./statistics`, `./needs` | Operator read view schemas for overviews, boards, desk state, tasks, runs, transcripts, agent sessions and their events, brains with labeled options, activity, statistics, and attention needs. |
| `./configuration`, `./workers`, `./github`, `./upgrade` | Configuration revisions and capabilities, worker preflight views, GitHub identity and access views, and upgrade status schemas. |
| `./conversation`, `./computer`, `./computer/*` (`agents`, `sentences`, `link`) | Supervisor conversation schemas and linked-computer protocol contracts. |
| `./errors`, `./messages`, `./messages/en.json` | Typed wire errors (`ApiError` subclasses), core ICU message catalog, and the English message JSON bundle. |
| `./changes`, `./open-union` | SSE `ChangeNotice` schemas, `StaleOn` invalidation annotations, and the forward-compatible `openUnion` schema helper. |
| `./web`, `./desktop` | `WebRoutes` URL builders for the web UI and desktop app origin/redirect constants. |

## Documentation

- [Operator HTTP API reference](https://docs.usine.dev/reference/operator-api/)
- [Access control reference](https://docs.usine.dev/reference/access/)
- [Operator surfaces](https://github.com/basaltbytes/usine/blob/main/docs/architecture/operator-surfaces.mdx)

## Contributing

Run checks and tests from the monorepo root:

```bash
pnpm install
pnpm exec turbo run check --filter=@usine/api
pnpm exec turbo run test --filter=@usine/api
```

See [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) for guidelines, or report problems in [GitHub Issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)
