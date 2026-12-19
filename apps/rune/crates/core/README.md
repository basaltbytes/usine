# usine-rune-core

This crate runs the [desktop client's](../../README.md) HTTP client, event stream, and background actor without a GUI dependency.

Public requests, authenticated requests, and the change stream share one connection pool for the active remote origin. The client negotiates HTTP/2 over TLS and decodes Brotli and gzip responses. When a saved token is available, the actor requests the API versions, sign-in options, and session in parallel. It checks compatibility before acting on the session result.

The actor reports the result of a write as soon as the server responds. It refreshes the visible data through the same coordinator that handles change notices. Independent reads run in parallel. Each resource has at most one request in flight. Navigation and attention refresh separately.

The actor reports project and task read errors separately from missing resources. Description errors identify the affected issue or pull request. Unknown change targets and stream resets refresh the same reads for the active page.

If an instance or project omits `can.converse`, the client treats that scope as read-only. The conversation client sends uploads with a new conversation and posts attachment references in replies. The actor reads selected files and saves downloads off the UI thread. The conversation timeline pairs tool events, groups reasoning and calls between messages and permission requests, and exposes the latest reasoning line. The usage projection compares the latest two cumulative reports in message order.

The client restores GitHub App credentials and requests a backup before replacing an App. The configuration client reads server templates and checks drafts without saving them. The loop codec preserves registered stream names, trigger settings, and explicit backfill choices. Loop and board lane edits retain additional server fields in nested objects, including outcomes and lane sources.

The actor returns the request ID from each `CallOperation` in its `OperationResult`, including when the local server is offline. The desktop client uses the ID to match concurrent calls to the same operation on different runs.
