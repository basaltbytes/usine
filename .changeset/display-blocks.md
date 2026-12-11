---
"@usine/core": minor
"@usine/api": minor
"@usine/server": minor
---

`@usine/core/display` completes the display blocks that every client draws without knowing the kind. `OperationAction` is a button that calls a declared operation with its `operation`, `parameters` and `repository`, asks first when `confirm` is set, and carries the `can` of the member who read it; `Action` is either it or an `OpenAction`, so a notice's `actions` in the operator API can hold both. `Entry` is one line of what happened: a label, an optional summary and link, and the state `done` or `failed`. A `Secret` field input now carries `set`, whether a value is set, and never the value.

The web UI draws each block with one generic component: a notice with the icon and colour of its severity and its sentence rendered as Markdown that shows raw HTML as text, an action button for either form of action, a form for a list of fields, and a line for an entry. In **Needs attention**, an entry without a layout of its own shows its sentence as plain text, and **Explanation** in its menu shows the whole notice.
