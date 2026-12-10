# @usine/api

The HTTP contract of a [usine](https://github.com/basaltbytes/usine) server: the API groups, the view schemas, and the wire errors that every client uses. The server implements this contract, and clients such as the web UI and the CLI build their typed clients from it.

The package depends only on `@usine/core` and `effect`, and imports no Node or platform module, so a browser bundle can import it. Supply the peer dependency `effect` at the pinned version.

`@usine/api` has its own version number, which is the API's version. Its 0.x versions carry no compatibility promise.

## Subpaths

| Subpath | Exports |
| --- | --- |
| `@usine/api/changes` | `ChangeNotice`: one notice of the change stream, with its `revision`, whether it is a `reset`, and the `changes` (`ChangeTarget` from `@usine/core/changes`) that it invalidates |
