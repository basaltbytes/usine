---
"@usine/server": patch
---

The Walkthrough tab reads the compiled payload from a walkthrough output's content, `{ payload, source }`, which is the shape that the walkthrough loop writes. It passed the whole content to the viewer, which answered that the data doesn't match the format it reads.
