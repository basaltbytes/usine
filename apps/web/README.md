# @usine/web

The browser UI static bundle and HTTP security header helpers for [usine](https://github.com/basaltbytes/usine).

Requires Node.js 22 or later.

## Installation

`@usine/server` depends on `@usine/web` at the matching release version and serves its built `dist/` bundle by default. Install `@usine/web` directly only when hosting the UI on a separate static server or reusing its security headers and sign-in page assets:

```sh
npm install @usine/web
```

## Usage

Import `webSecurityHeaders` to apply the expected Content-Security-Policy and framing headers when serving the static bundle, or import `stylesheet` and `logo` for server-rendered authentication pages:

```ts
import { webSecurityHeaders } from "@usine/web";
import { logo, stylesheet } from "@usine/web/auth-page";

// Pass the API origin when the UI is served from a different host than @usine/server.
const headers = webSecurityHeaders("https://usine.example.com");

// Inline the compiled theme CSS and SVG mark in a server-rendered sign-in page.
const authHtml = `<!doctype html>
<html>
  <head><style>${stylesheet}</style></head>
  <body>${logo}</body>
</html>`;
```

When hosting `dist/` separately on the same site as `@usine/server`, serve `index.html` for client routes, attach `webSecurityHeaders(apiOrigin)` to the shell and assets, serve `{"api":"https://usine.example.com"}` at `/usine-client.json`, and pass `--ui-url` to `usine up`. To serve a custom local build directly from the server, run `usine up --web <dir>`.

## Exports

| Subpath | Exports | Description |
| --- | --- | --- |
| `@usine/web` | `webSecurityHeaders(apiOrigin?)` | Returns CSP, framing, content-type, referrer, and permissions headers for the app shell and static assets. |
| `@usine/web/auth-page` | `stylesheet`, `logo` | Prebuilt CSS tokens and SVG mark for server-rendered authentication pages. |
| `@usine/web/package.json` | Package metadata | Resolves the installed package path and its `dist/` static assets directory. |

## Contributing

Inside the [usine monorepo](https://github.com/basaltbytes/usine), develop, build, type-check, and run targeted unit or browser tests from the repository root:

```sh
pnpm --filter @usine/web exec vite
pnpm --filter @usine/web build
pnpm exec turbo run check --filter=@usine/web
pnpm --filter @usine/web exec vitest run --project=unit src/lib/version.test.ts
pnpm --filter @usine/web exec vitest run --project=browser src/features/configuration/components/upgrades.browser.test.tsx
```

Before editing UI code, read [apps/web/AGENTS.md](https://github.com/basaltbytes/usine/blob/main/apps/web/AGENTS.md) and [apps/web/DESIGN.md](https://github.com/basaltbytes/usine/blob/main/apps/web/DESIGN.md). Run `pnpm gate` before pushing changes. See [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) and [GitHub Issues](https://github.com/basaltbytes/usine/issues) for contributor workflow and bug reports.

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)
