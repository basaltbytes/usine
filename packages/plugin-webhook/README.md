# @usine/plugin-webhook

The bundled `webhook` plugin sends JSON from the usine server to an endpoint that the instance administrator declares in `usine.yaml`.

```yaml
plugins:
  webhook:
    endpoints:
      ops:
        url: https://hooks.example.com/usine
        auth: { scheme: bearer, secret: ops_token }
    secrets: { ops_token: NOTIFY_TOKEN }
```

Set `NOTIFY_TOKEN` in the instance environment. Omit `auth` and the secret mapping for a public endpoint. A loop can send a message when the run fails.

```yaml
effects:
  - use: webhook.post
    on: [failed]
    with:
      endpoint: ops
      body: { message: "{{ run.loop }} failed" }
```

Omit `body` to send the run, item, and work repository. Deduplicate deliveries by the `Usine-Origin` and `Usine-Delivery` headers. A retry from Needs attention uses the same key and body. See [Plugin settings](https://docs.usine.dev/reference/configuration/plugins/) for delivery and authentication details.
