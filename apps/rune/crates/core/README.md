# usine-rune-core

This crate runs the [desktop client's](../../README.md) HTTP client, event stream, and background actor without a GUI dependency.

The actor loads run reading positions from `reader.json` in the desktop data directory at startup and writes updates atomically. The file contains run and attempt IDs, transcript positions, and disclosure settings. Transcript text and tool output stay out of the file.

Public requests, authenticated requests, and the change stream share one connection pool for the active remote origin. The client negotiates HTTP/2 over TLS and decodes Brotli and gzip responses. When a saved token is available, the actor requests the API versions, sign-in options, and session in parallel. It checks compatibility before acting on the session result.

The actor reports the result of a write as soon as the server responds. It refreshes the visible data through the same coordinator that handles change notices. Independent reads run in parallel. Navigation and attention refresh separately.

The actor dispatches the first change notice after an idle period immediately and combines subsequent notices for 250 ms. Each resource has at most one read in progress and one pending refresh. While the window is hidden, the actor updates attention and unread counts and combines the remaining requests until the window returns. Task views trigger merge checks for new or changed open pull requests. Operators can also request a check directly.

The actor reports project and task read errors separately from missing resources. Description errors identify the affected issue or pull request. Board lane responses include the requested offset so the app can distinguish a first-page refresh from a request for more cards, even when either request fails. Unknown change targets and stream resets refresh the same reads for the active page.

If an instance or project omits `can.converse`, the client treats that scope as read-only. The conversation client sends uploads with a new conversation and posts attachment references in replies. The actor reads selected files and saves attachments and step outputs off the UI thread. It writes the JSON response directly to the chosen path and reports read and write errors to the app. The conversation timeline pairs tool events, groups reasoning and calls between messages and permission requests, and exposes the latest reasoning line. The usage projection compares the latest two cumulative reports in message order.

For questions on **Files**, the client filters conversations by the task review anchor and loads the most recently active match in the project. The actor routes the result to the task and leaves the selected conversation unchanged.

Manual GitHub access checks bypass the navigation cache and share the setup read with automatic polling. The actor reports when a check starts, completes, or fails. It includes the runtime state with each setup read and requests the supervisor's conversation status when setup allows activation and the runtime is running. The desktop offers to replace a GitHub App only when the runtime is stopped. The client restores GitHub App credentials and requests a backup before replacing an App.

After a configuration entity loads, the actor requests its newest revision with `limit=1`. The editor can display the entity while the request runs. The revision event identifies the entity and configuration head so the editor can ignore late results.

The configuration client reads server templates and checks drafts without saving them. Flow snapshots retain the edit and delete permissions that the server reports for each entity. The loop codec preserves registered stream names, trigger settings, and explicit backfill choices. Loop and board lane edits retain additional server fields in nested objects, including outcomes and lane sources.

The configuration client decodes each stream's CEL environment from `GET /api/configuration/capabilities`. The Flow editor groups field paths by variable and nested object in declaration order. List members use `[0]` as an editable index.

The actor returns the request ID from each `CallOperation` in its `OperationResult`, including when the local server is offline. The desktop client uses the ID to match concurrent calls to the same operation on different runs.
