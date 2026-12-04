---
"@usine/server": minor
---

**Configuration > Loops** has a **Flow** view that draws the label changes of one project's loops. The project's labels are in one row in lane order, each loop is under the first label it starts on, and a line goes from each of its rows (at start, CI passes, each named outcome, question, blocked) to every label that usine adds then. A label that no loop uses, and one that only people add, says so above it. Pointing at or selecting a label, a loop, or a line fades everything that isn't linked to it. Project maintainers can change a row's labels in place, or a loop's start labels and outcomes in its side panel; **Save** writes each changed loop with the revision the page read, keeps a loop that someone else changed as a draft with the conflict, and shows the server's validation message on the row it concerns. Other members see the same view without editing controls.
