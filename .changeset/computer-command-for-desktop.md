---
"@usine/server": minor
---

`usine computer check` prints what usine finds about Claude Code and Codex on this computer as one line of JSON, without an instance, with whether each agent can run and the path of its program. `usine computer sign-in claude|codex` starts the sign-in of that agent with the binary that usine runs. `usine computer <instance-url> --report` writes each change of its connection, the number of its open turns, and the reason that it ends to standard output, as one JSON object per line. A path from `--claude` or `--codex` without a program is now an error, instead of running another one from `PATH`, and a program that can't start no longer falls back to `PATH` either. With such a path, the command also refuses a data folder that `PATH` can't name, because its path contains `:`, or `;` on Windows. The instance refuses a computer that you removed, so it returns only under a new `--id`.
