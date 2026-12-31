---
"@usine/api": patch
"@usine/core": minor
"@usine/server": patch
---

The web app's **Flow** view draws the labels that a loop sets through `github.labels` effects, including on the issues that its run opened, so you can follow the hand-off from a loop on a plugin's stream to the loop that the label starts. Renaming a label in **Flow** also renames it in these effects, and the run page names the opened issue that usine labeled.
