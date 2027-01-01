---
"@usine/server": patch
---

On a global npm install, `usine upgrade` names the commands that upgrade it: `usine backup <file>`, `npm install --global @usine/server@<version>`, and `usine restart`. When another version is installed beside the running one, `usine status` says to run `usine backup <file>` before `usine restart`.
