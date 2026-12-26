# usine-rune-plugin-contract

What `init.js` and plugin folders of the desktop app can import, declare, and read. The contract doesn't depend on Rune.

`contract.json` is the source. After you change it, write the files that follow from it:

```sh
cargo run -p usine-rune-plugin-contract -- --write
```

| File                 | Holds                                                                |
| -------------------- | -------------------------------------------------------------------- |
| `usine.d.ts`         | The modules `@usine/desktop` and `@usine/desktop/init`, for editors  |
| `usine.schema.json`  | The JSON schema of `plugin.json`                                     |
| `src/generated.rs`   | The names that the app registers, and the types of `plugin.json`     |

CI runs `--check`, which fails when a file differs.

A test of `usine-rune` compares the slots of the window with `slots`. A new slot needs a row there: the shape that a script returns for it, or the reason why scripts can't use it.

While the major version is 0, the app runs a plugin only when its `contract` is exactly `version`.
