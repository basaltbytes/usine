---
"@usine/config": minor
"@usine/orchestrator": minor
"@usine/server": minor
---

A project without a lane map gets a **Set up lanes** step at `/projects/<id>/lanes`, linked from its board, opened after a project is created in **Configuration > Projects**, and opened by **Open usine** at the end of setup. The step offers the standard lane map (Backlog, Ready, In progress, Review, Ready to merge, and Done) and preselects, for each standard label, the repository label with the same name regardless of case, or the standard label. Each label can map to another repository label or to **None**, and the labels that usine uses outside the standard map follow as more lanes; one named like another lane takes the name `<label> (label)`. Saving writes the project's lanes and a declaration for each chosen label that GitHub doesn't have in one configuration revision, through `PUT /api/projects/:project/lanes`. Without a lane map, the board now shows Backlog, one lane per label that the configuration declares or a loop references, and Done, instead of a lane per GitHub label; other labels stay on the cards. The board keeps the lane map's order. `@usine/config/board` exports `standardLanes`, `labelLane`, and `laneLabels`, and `@usine/config/project` exports `boardLabels` and `Lanes`. The quickstart's `usine.yaml` declares the standard lane map and its labels.
