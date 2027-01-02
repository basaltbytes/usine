# usine-rune-plugin-contract

What `init.js` and plugin folders of the desktop app can import, declare, and read. The contract doesn't depend on Rune.

`contract.json` is the source. `manifest.json` has the fields of `plugin.json`, and `ui.json` has the properties of the nodes in `@usine/desktop/ui`. The `groups` of `ui.json` hold the properties that several nodes share. In `usine.d.ts`, each group is an interface, such as `SizeProps` for `size`. After you change one of the three files, write the files that follow from them:

```sh
cargo run -p usine-rune-plugin-contract -- --write
```

| File                 | Holds                                                                |
| -------------------- | -------------------------------------------------------------------- |
| `usine.d.ts`         | The modules that scripts import, for editors                         |
| `usine.schema.json`  | The JSON schema of `plugin.json`                                     |
| `src/generated.rs`   | The names that the app registers, and the types of `plugin.json`     |
| `shapes.rs` in `src/generated/` | The names of the fields of each shape                     |
| `manifest.md`, `functions.md`, and `ui.md` in `apps/docs/src/content/docs/reference/desktop-plugins/` | The reference pages of the docs |

Each function and each field needs a `doc`, in Markdown. `--write` and `--check` fail when one is missing, and name it.

CI runs `--check`, which fails when a file differs.

A test of `usine-rune` compares the slots of the window with `slots`. A new slot needs a row there: the shape that a script returns for it, or the reason why scripts can't use it.

While the major version is 0, the app runs a plugin only when its `contract` is exactly `version`.
