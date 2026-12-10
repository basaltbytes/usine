# @usine/plugin

The plugin contract of [usine](https://github.com/basaltbytes/usine). A plugin has two parts. Its manifest is data: its name, the schema of its settings, its secrets, the hosts it may reach, the optional host services it uses, the streams of trigger events it declares, and the catalog of the messages it emits. The server reads the manifest, sends it to a client, or stores it without running plugin code. Its layer is behaviour: an Effect `Layer` that provides its handlers, built against the host services that the server lends it.

0.x APIs change without notice. The package depends on `@usine/core` and on no other `@usine` package. Supply the peer dependency `effect` at the pinned version.

## Subpaths

| Subpath | Exports |
| --- | --- |
| `@usine/plugin` | `Plugin`, `definePlugin`, `PluginError`, `PluginHandlers`, `SecretDeclaration`; `PluginName`, `StreamName`, `HostServiceName`, and `SourceFailure`, re-exported from `@usine/core/plugin` |
| `@usine/plugin/stream` | `StreamDescriptor`, a stream's declaration, with its `SettingField`s, `StreamCondition`, `StreamSubject`, and `LoopKey`s |
| `@usine/plugin/source` | `TriggerSource` and its `Sources` handler service; what the core gives a source (`SourceContext`, `Subscriptions` with each `SubscribedLoop` and `SubscribedRepository`, `TriggerIntake`) and what it returns (`IntakeResult`, `LoopEvaluationFailure`); `Observation`, `PendingReset`, `ObservedItem`, `CurrentItem`, `ApprovalNotes`, `RefreshHint`, and `RevokeScope` |
| `@usine/plugin/host` | The host services of `Host<Settings>`: `PluginSettings`, `PluginSecrets`, `PluginHttp`, `PluginCursors`, and `PluginFailures` with its `SourceFailureReport`; `HostPattern`, `allowsHost`, and `restrictEgress`; `SecretId`; `checkFailureReport` |
| `@usine/plugin/message` | `MessageDeclaration`, and the catalog format of `@usine/core/message` |
| `@usine/plugin/manifest` | `manifestJson`, the manifest as JSON (`PluginManifestJson`), and `ManifestEncodingError` |
| `@usine/plugin/testing` | `testLayer` and `testHost`, which build a plugin's layer against fake host services, `TestHost`, what they recorded, and `checkReportedCodes` |

## Declaring a plugin

`definePlugin` checks a plugin where it is declared. Every field except `layer` is the manifest. A plugin's name prefixes every name it contributes: its streams are `<plugin>.<stream>`, such as `sentry.issue`, and its message codes `<plugin>.<name>`. A stream's descriptor holds no function: `settings` is a schema, `environment` is the CEL `Environment` of a loop's `if` and prompt, and the flags tell the core how a loop on the stream behaves.

The layer provides `Sources`, whose `source` is the plugin's `TriggerSource`, or `Sources.none` for a plugin without one. A plugin provides at most one source. Its `run` reads the tool for the loops that `SourceContext.subscriptions` gives and hands each observation to `TriggerIntake.observe`; the core evaluates triggers and opens runs. A source of a `subject: "item"` stream also provides `current`, and one of a `labels: true` stream provides `labels`.

## Host services

`Host<Settings>` is what every plugin's layer receives:

- `PluginSettings<Settings>()`: the plugin's decoded settings.
- `PluginSecrets`: the value of each secret that the manifest declares, as `Redacted`, or `None` for an optional secret that isn't set.
- `PluginHttp`: an `HttpClient` that refuses every host outside `egress`. `restrictEgress` builds it from another client.
- `PluginCursors`: durable cursors, stored under `plugin:<name>:`.
- `PluginFailures`: `replace(reports)` replaces the plugin's current failures. A `SourceFailureReport` is a `SourceFailure` without `title` and `message`, which the server builds from the catalog entry of its code. `checkFailureReport` refuses a report whose code isn't in the catalog, whose entry has no title, or whose data doesn't decode with the entry's schema.

An optional host service, such as `github`, is one that the plugin names in `uses`. Its tag is declared in the service's own package, and the plugin names it as `definePlugin`'s second type argument; a layer that needs a service the plugin doesn't name doesn't type-check.

## Messages

A plugin doesn't write sentences in its handlers. Its manifest holds one `MessageDeclaration` for each code it emits: the schema of the code's data, and its English template and title as ICU MessageFormat patterns. The server builds each sentence with `renderMessage`.

## Manifest JSON

`manifestJson(plugin)` encodes the manifest: each schema as a JSON Schema document (draft 2020-12, with its definitions under `$defs`), and each environment in its JSON form. It fails with `ManifestEncodingError` for a manifest that holds a function or a field that the manifest doesn't define, so no behaviour hides in it.

## Testing

`testLayer(plugin, { settings, secrets, http })` builds the plugin's layer against fake host services: the given settings, in-memory secrets, an HTTP client that sends requests to egress hosts through `http` and refuses the others, an in-memory cursor store, and a recorder of failure reports. `TestHost` reads what the plugin recorded, and `checkReportedCodes(plugin)` fails for a reported code that the plugin's catalog doesn't hold with a title.
