# @usine/plugin

To receive events across the instance, declare `factoryEvents` and provide `FactoryEventListener` from `@usine/plugin/factory-events` in the layer. Choose from `run.closed`, `need.opened`, and `need.closed`. The server calls `handle(event)` in order, one event at a time, with a 30-second timeout. Persist the last processed `event.sequence` with your result so that a repeat after a crash has no effect. See [echo](../../examples/plugins/echo/).

A plugin lists `EffectDefinition` entries in `effects` and provides `EffectHandlers` from `@usine/plugin/effect` in its layer. Set `revertible` exactly when the handler provides `revert`. Each definition pairs the manifest fields of `EffectSpec` with a required `plan`. Its pure `check` and `bind` functions work even while the layer is stopped. The live handler supplies `apply` and `revert`. An egress entry such as `{ setting: "endpoints.*.url" }` allows the hosts read from those settings.

The plugin contract of [usine](https://github.com/basaltbytes/usine). A plugin has two parts. Its manifest is data: its name, the schema of its settings, its secrets, the hosts it may reach, the optional host services it uses, the streams of trigger events it declares, the catalog of the messages it emits, its webhook entry point, and the operations that a signed-in person can ask it to do. The server reads the manifest, sends it to a client, or stores it without running plugin code. Its behaviour is its layer, an Effect `Layer` that provides its handlers, built against the host services that the server lends it, and its settings check.

0.x APIs change without notice. The package depends on `@usine/core` and on no other `@usine` package, and re-exports what a plugin names from it, so a plugin can import `@usine/plugin` alone. Supply the peer dependency `effect` at the pinned version. `examples/plugins/echo` in the repository is a plugin built outside the workspace, and a template for plugin authors.

## Agent tools

Declare each tool in `tools` with a `ToolSpec` from `@usine/plugin/tool`. Use a name such as `tracker.get_issue` with your plugin’s prefix and at most 48 characters. Set `acts` for any call that changes external state. The manifest includes JSON Schemas for parameters, results, and optional bounds.

Provide the matching `ToolHandlers` map in your layer with `toolHandlers`. Capture credentials from `PluginSecrets` in the layer. The server decodes arguments and bounds. Check `context.bounds` on every call and fail with `ToolRefusedError` if the request exceeds them. Return only data the agent can read, including in refusal messages. On interruption, stop any work you started outside Effect. An action can still have taken effect when the agent stops waiting.

## Source items

Build an opaque key with `sourceItemKey(plugin.name, parts)` from `@usine/plugin/source`. Implement `TriggerSource.describe` to return an `ItemRef` with a label and an optional link using only the key, stream, and stored payload.

Set the stream's `repository` to `"source"` if the event names a repository or `"none"` if it doesn't. Use the same scope in observations, gone notifications, and unsettled reads. Each observation supplies an integer `ordinal` for descending display order and a `settledAt` time for output retention. Leave `settledAt` empty for active items. `intake.unsettled` returns their keys and stored payloads so the source can check for missed updates. The intake returns only your plugin's pending cycle resets. A reset without a stored projection has no repository.

Use `intake.previous(key)` to read the last stored payload for one of your items, including a settled item. It returns `None` if no payload is available and refuses keys outside your plugin's namespace.

When `current` rechecks a queued event, return `CurrentItem.Superseded()` if the observation has expired but the item still exists. This skips just that event. Return `CurrentItem.Gone()` when the item itself is gone.

## Subpaths

| Subpath | Exports |
| --- | --- |
| `@usine/plugin` | `Plugin`, `definePlugin`, `PluginError`, `PluginHandlers`, `SecretDeclaration`; `PluginName`, `StreamName`, `HostServiceName`, and `SourceFailure`, re-exported from `@usine/core/plugin` |
| `@usine/plugin/stream` | `StreamDescriptor`, a stream's declaration, with its `SettingField`s, `StreamCondition`, `StreamSubject`, and `LoopKey`s; the CEL environment of a loop's `if` and prompt (`Environment`, `ObjectType`, `ObjectField`, `TypeReference`, and `Variable`), re-exported from `@usine/core/expression` |
| `@usine/plugin/source` | `TriggerSource`, with its `delivered` handler of webhook deliveries, and its `Sources` handler service; what the core gives a source (`SourceContext`, `Subscriptions` with each `SubscribedLoop` and `SubscribedRepository`, `TriggerIntake`) and what it returns (`IntakeResult`, `LoopEvaluationFailure`); `Observation`, `PendingReset`, `ObservedItem`, `CurrentItem`, `ApprovalNotes` and its `ApprovalHold`, `RefreshHint`, and `RevokeScope`; `ItemKey` and `RepositoryName`, re-exported from `@usine/core` |
| `@usine/plugin/host` | The host services of `Host<Settings>`: `PluginSettings`, `PluginSecrets`, `PluginHttp`, `PluginCursors`, and `PluginFailures` with its `SourceFailureReport`; `HostPattern`, `allowsHost`, and `restrictEgress`; `SecretId`; `checkFailureReport` and `checkRepairs` |
| `@usine/plugin/webhook` | `WebhookDeclaration` with its `WebhookSignature`, `MAX_WEBHOOK_BODY`, `WebhookDelivery`, and `DeliveryRefused` |
| `@usine/plugin/operation` | `OperationDescriptor`, the `Operations` handler service with each `OperationHandler`, `OperationCall` with its `OperationCaller`, `OperationOutcome`, and `OperationRefusal`; `OperationName` and `OperationScope`, re-exported from `@usine/core/plugin` |
| `@usine/plugin/settings-check` | `SettingsCheck`, `SettingsProblem`, and `CandidateHost` |
| `@usine/plugin/preflight` | `PluginPreflight`, `PreflightFinding`, the `Preflight` handler service, and `preflight`, which provides it |
| `@usine/plugin/message` | `MessageDeclaration`, and the catalog format of `@usine/core/message` |
| `@usine/plugin/manifest` | `manifestJson`, the manifest as JSON (`PluginManifestJson`), and `ManifestEncodingError` |
| `@usine/plugin/testing` | `testLayer` and `testHost`, which build a plugin's layer against fake host services, `TestHost`, what they recorded, and `checkReportedCodes` |

## Declaring a plugin

`definePlugin` checks a plugin where it is declared. Every field except `layer` and `checkSettings` is the manifest. A plugin's name prefixes every name it contributes: its streams are `<plugin>.<stream>`, such as `sentry.issue`, and its message codes `<plugin>.<name>`. A stream's descriptor holds no function: `settings` is a schema, `environment` is the CEL `Environment` of a loop's `if` and prompt, and the flags tell the core how a loop on the stream behaves.

The layer provides `Sources`, whose `source` is the plugin's `TriggerSource`, or `Sources.none` for a plugin without one, and `Operations`, or `Operations.none` for a plugin without operations. It can also provide a `Preflight`; see [Preflight](#preflight). A plugin provides at most one source. Its `run` reads the tool for the loops that `SourceContext.subscriptions` gives and hands each observation to `TriggerIntake.observe`; the core evaluates triggers and opens runs. `SourceContext.changed` completes when the configuration is loaded again, so a source that waits between reads can read its subscriptions again at once. A source of a `subject: "item"` stream also provides `current`, and one of a `labels: true` stream provides `labels`.

## Webhook entry point

A plugin that receives deliveries from its tool declares `webhook`: the signature scheme, `hmac-sha256` over the raw body in a header with an optional prefix, or a `bearer` token, the declared secret that verifies it, and the largest body, at most 25 MiB. The server serves it at `POST /webhooks/<plugin name>`. It reads the body within that size and 10 seconds, verifies the signature over the raw bytes in constant time, and calls the source's `delivered` within 2 seconds. A delivery is a signal to read again: `delivered` decodes what it needs and queues a re-read, and the tool's API gives the item's state. `delivered` fails with `DeliveryRefused` for a delivery that doesn't hold what the tool sends.

The server answers 204 for a delivery that `delivered` took; 400 for a body over the limits or a `DeliveryRefused`; 401 for a missing or invalid signature; 404 for an unknown plugin, one without a webhook, or one whose source has no `delivered`; and 503 when the secret isn't set, the plugin isn't running, or `delivered` didn't answer in time.

## Operations

An operation is something that the server does, at the request of a signed-in person, by running the plugin's code, such as "Check again now". Its `OperationDescriptor` is data: its name, `<plugin>.<operation>`, the catalog entry of its label, the schema of its parameters, the right it requires, its scope (`instance` or `repository`), and whether a client asks for a confirmation. The layer's `Operations` service maps each declared name to its `OperationHandler`.

The server checks the caller's right before any plugin code runs, decodes the parameters, and runs the handler within 30 seconds. A handler returns an `OperationOutcome`, or fails with an `OperationRefusal`, each a code of the plugin's catalog and its data. A handler never checks rights. A failure's `repairs` can name an operation, with its parameters, beside the addresses it opens.

## Settings check

`checkSettings` checks the plugin's settings against the instance, such as a project that doesn't exist in the tool. It doesn't use the layer: it reads `CandidateHost<Settings>`, built from the configuration being checked, and the facts of the optional host services that the plugin lists in `uses`, whose tags the plugin names as `definePlugin`'s third type argument. It returns a `SettingsProblem` for each wrong setting, with the setting's path and a code of the plugin's catalog with a title. The server runs it for at most 10 seconds before it builds the layer: a problem keeps the plugin stopped, and a check without a result doesn't. It also runs it, within the same 10 seconds, at each save and import of the configuration that changes the plugin's entry or the facts it reads: a problem refuses the save at `plugins.<name>.<path>`, and a check without a result refuses a save that adds or changes the plugin's entry.

## Preflight

A plugin's layer can provide a preflight with `preflight(check)` from `@usine/plugin/preflight`, which checks that the plugin can reach its tool with its settings and secrets, such as a token that the tool refuses. `check` returns a `PluginPreflight`: `Passed`; `Degraded`, when the plugin can run with its findings; or `Failed`, when it can't run until they are fixed. Use the settings check to report invalid settings.

Each `PreflightFinding` supplies a `code` from a catalog entry with a title and the `data` for its message. For a `Degraded` result, add `source: { key, repairs }` to a finding that the running source tracks. Use the same nonempty `key` as the source report and list the repair actions in button order. **Needs attention** shows the finding separately, in place of any source report with that key. The next call to `PluginFailures.replace(reports)` replaces all source findings from the preflight. Pass `[]` to clear them when the source has no failures. Findings without `source` stay grouped in the plugin's preflight entry.

The server runs the preflight for at most 60 seconds before it starts the plugin's source, which includes each start after a change of the plugin's settings or secrets. A `Failed` preflight, or one that doesn't answer, leaves the plugin stopped with its findings as a need, and the server runs it again with backoff, or at once when the plugin's entry changes. A layer that doesn't provide `Preflight` has no preflight.

## Host services

`Host<Settings>` is what every plugin's layer receives:

- `PluginSettings<Settings>()`: the plugin's decoded settings.
- `PluginSecrets`: the value of each secret that the manifest declares, as `Redacted`, or `None` for an optional secret that isn't set. The plugin's entry under `plugins` maps each secret ID to an environment variable, which the server reads from its environment over the instance's `.env`.
- `PluginHttp`: an `HttpClient` that refuses every host outside `egress`. `restrictEgress` builds it from another client.
- `PluginCursors`: durable cursors, stored under `plugin:<name>:`.
- `PluginFailures`: `replace(reports)` replaces the plugin's current failures. A `SourceFailureReport` is a `SourceFailure` without `title` and `message`, which the server builds from the catalog entry of its code. `checkFailureReport` refuses a report whose code isn't in the catalog, whose entry has no title, or whose data doesn't decode with the entry's schema, and `checkRepairs` one whose repair names an operation that the plugin doesn't declare or parameters that its schema doesn't decode.

An optional host service, such as `github`, is one that the plugin names in `uses`. Its tag is declared in the service's own package, and the plugin names it as `definePlugin`'s second type argument; a layer that needs a service the plugin doesn't name doesn't type-check.

## Installing and compatibility

An operator installs a plugin's package in the instance folder with `npm install --save-exact` and declares it under `plugins` in `usine.yaml`, with its `package`, its `secrets`, and its settings directly under its name. The server loads it at startup and refuses it, before any of its code runs, when its package doesn't declare a peer range on `@usine/plugin` that accepts the server's version, or would load a second copy of `effect`, `@usine/plugin`, or the package of a host service it uses. Declare `@usine/plugin` and `effect` as peer dependencies. During 0.x, a caret range accepts one minor: `^0.4.0` accepts 0.4.x only. From 2.0.0, the server also loads a plugin of the previous major through an adapter. Its `package.json` names the package of an optional host service, such as `@usine/github`, exactly when its manifest lists the service in `uses`. Its settings schema can't declare `package` or `secrets`, which are the core's keys of its entry. See the [plugins reference](https://docs.usine.dev/reference/configuration/plugins/).

## Messages

A plugin doesn't write sentences in its handlers. Its manifest holds one `MessageDeclaration` for each code it emits: the schema of the code's data, and its English template and title as ICU MessageFormat patterns. The server builds each sentence with `renderMessage`.

## Manifest JSON

`manifestJson(plugin)` encodes the manifest, everything except `layer` and `checkSettings`: each schema, an operation's parameters included, as a JSON Schema document (draft 2020-12, with its definitions under `$defs`), and each environment in its JSON form. It fails with `ManifestEncodingError` for a manifest that holds a function or a field that the manifest doesn't define, so no behaviour hides in it.

## Testing

`testLayer(plugin, { settings, secrets, http })` builds the plugin's layer against fake host services: the given settings, in-memory secrets, an HTTP client that sends requests to egress hosts through `http` and refuses the others, an in-memory cursor store, and a recorder of failure reports. `TestHost` reads what the plugin recorded, and `checkReportedCodes(plugin)` fails for a reported code that the plugin's catalog doesn't hold with a title, or a repair that names an operation the plugin doesn't declare.
