# @usine/plugin-webhook

The `webhook` plugin for [usine](https://github.com/basaltbytes/usine). It is bundled with `@usine/server` and provides the `webhook.post` loop effect to send JSON payloads to administrator-configured HTTP endpoints.

## Configuration

Because `@usine/server` bundles this plugin, do not set `package` under `plugins.webhook`. Declare each destination under `endpoints`, and map any bearer token secret IDs under `secrets`.

```yaml
plugins:
  webhook:
    endpoints:
      ops:
        url: https://hooks.example.com/usine
        auth:
          scheme: bearer
          secret: ops_token
    secrets:
      ops_token: NOTIFY_TOKEN
```

### Settings and secrets

- **Plugin name**: `webhook`
- **`endpoints.<name>.url`** (required per endpoint): HTTPS URL, or a loopback HTTP URL (`localhost`, `127.0.0.1`, `[::1]`) without embedded credentials.
- **`endpoints.<name>.auth`** (optional): `{ scheme: bearer, secret: <secret_id> }`. Omit `auth` for an unauthenticated endpoint.
- **`secrets.<secret_id>`** (required when referenced by `auth.secret`): environment variable containing the bearer token.

## Effects

- **`webhook.post`**: sends an HTTP POST with a JSON body on any loop moment (`start`, `question`, `blocked`, `outcome`, `ci_green`, `succeeded`, `failed`, `canceled`, or `handed_off`).
  - `endpoint` (required): literal name of an endpoint declared in `plugins.webhook.endpoints`.
  - `body` (optional): JSON object whose string values support CEL interpolation (`{{ ... }}`). When omitted, sends `{ run, item, repository }`.

Deliveries include `Usine-Origin` (instance ID) and `Usine-Delivery` (stable delivery key) headers for deduplication. Requests time out after 10 seconds, do not follow redirects, and retry network errors, HTTP 429, and 5xx responses up to three times with exponential backoff.

```yaml
effects:
  - use: webhook.post
    on: [failed]
    with:
      endpoint: ops
      body:
        message: "{{ run.loop }} failed"
```

## Documentation

- [Install a plugin](https://docs.usine.dev/guides/install-a-plugin/)
- [Plugins reference](https://docs.usine.dev/reference/configuration/plugins/)

## Contributing

From the [usine monorepo](https://github.com/basaltbytes/usine), run checks and tests with Turborepo:

```sh
pnpm exec turbo run check --filter=@usine/plugin-webhook
pnpm exec turbo run test --filter=@usine/plugin-webhook
```

See [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) and report issues in [GitHub Issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)
