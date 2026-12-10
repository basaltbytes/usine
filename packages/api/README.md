# @usine/api

The HTTP contract of a [usine](https://github.com/basaltbytes/usine) server: the API groups, the view schemas, and the wire errors that every client uses. The server implements this contract, and clients such as the web UI and the CLI build their typed clients from it.

The package depends only on `@usine/core` and `effect`, and imports no Node or platform module, so a browser bundle can import it. Supply the peer dependency `effect` at the pinned version.

`@usine/api` has its own version number, which is the API's version. Its 0.x versions carry no compatibility promise.

## Subpaths

| Subpath | Exports |
| --- | --- |
| `@usine/api` | `UsineApi`, the whole instance API, from which a client builds its client and the server its OpenAPI document; `AccountApi`, the sign-in, setup, and provider groups that the server serves apart from the operator groups; `DocumentationApi`, the group of the OpenAPI document |
| `@usine/api/auth` | `AuthApi`, the sign-in and member group: `Member`, `GitHubUser`, `TokenName`, `OperationId`, the request bodies, `AuthError` with its `AuthenticationError` body and `authenticationErrors`, `AuthenticationHttpPolicy`, and `SqliteReaderState` of the health check |
| `@usine/api/setup` | `SetupApi`, the setup group: `SetupState`, `PersonalOption`, `SetupIdentityOutcome` with `RefusedRepository`, and the request bodies `IdentityRequest`, `ManifestRequest`, and `RestoreRequest` |
| `@usine/api/providers` | `ProviderApi`, the provider connection group: `ProviderStatus`, `ProviderTarget`, `ProviderLoginView` with `ProviderLoginState`, and the request bodies |
| `@usine/api/operator` | `OperatorApi` with its `operator`, `conversation`, and `walkthrough` groups; `OperatorHttpPolicy`, the middleware that a server provides and a client ignores; `OperatorHttpError` and the refusals of reloads and configuration writes; the request parameters and payloads |
| `@usine/api/overview` | `FactoryOverview` and `ProjectView` |
| `@usine/api/board` | The board of a project: `BoardView`, its lanes, tasks, and item links |
| `@usine/api/task` | `TaskView`, `ItemView`, and the pull request merge views |
| `@usine/api/run` | The run views: summaries, details, attempts, failures, pages, GitHub changes, and usage |
| `@usine/api/transcript` | The transcript page of a run and the requests that read it |
| `@usine/api/desk` | `DeskView`: what each worker and loop is doing or waiting for |
| `@usine/api/needs` | `NeedView` and each need, with the failures that they report |
| `@usine/api/configuration` | The configuration views: settings, loops, workers, the summary, entities, revisions (`ConfigurationRevisionDetailView` with each change's text), and save progress; `ConfigurationDraft` and `ConfigurationDraftView`, a draft that the server reads without storing it; `ConfigurationCapabilitiesView` with its `StreamView`s and `CelEnvironmentView`; and `FlowLoopJson`, the fields of a loop's form JSON that draw its label flow |
| `@usine/api/statistics` | The statistics views and their window |
| `@usine/api/conversation` | The supervisor conversation views and payloads |
| `@usine/api/workers` | The machine and provisioner views |
| `@usine/api/upgrade` | `UpgradeView` and `UpgradeRequest` |
| `@usine/api/github` | `GitHubAccessView` and `GitHubIdentityView`, and the GitHub records that views show: `AccessProblem` with its eleven variants, `AppIdentity` and `InstallationSummary`; `GitHubAccount` with `AccountType`; `AppSlug`, `AppId`, `TokenSource`, and `WorkflowAccess`. They have the JSON form and the identifiers of the `@usine/github` records; the server converts its records to them |
| `@usine/api/changes` | `ChangeNotice`: one notice of the change stream, with its `revision`, whether it is a `reset`, and the `changes` (`ChangeTarget` from `@usine/core/changes`) that it invalidates |
