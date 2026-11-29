---
"@usine/orchestrator": patch
"@usine/server": patch
---

A configuration save or reload that worker preflight refuses leaves each worker's recorded preflight as it was, as it leaves the running configuration. A worker's checks, and the state that the overview and the desk show, count only the harnesses of the running configuration's agents. An on-demand preflight drops the stored result of a harness that no saved agent uses.
