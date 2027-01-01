---
"create-usine": patch
---

`pnpm create usine` works with pnpm 11 and 12: the new folder has a `pnpm-workspace.yaml` that tells pnpm to skip the install script of `protobufjs`, which usine doesn't need.
