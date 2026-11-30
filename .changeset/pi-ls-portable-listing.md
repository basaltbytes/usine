---
"@usine/agents": patch
---

Pi's hosted `ls` tool lists a directory with the host's Node.js, as the hosted `read`, `find`, and `grep` tools do, instead of `find -printf`. The listing now works on hosts whose `find` lacks `-printf`, such as macOS.
