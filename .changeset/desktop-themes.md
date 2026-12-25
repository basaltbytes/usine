---
"@usine/server": patch
---

The desktop app has seven themes: Catppuccin Mocha (the default), Tokyo Night, Gruvbox Dark, and Nord are dark, and Catppuccin Latte, Solarized Light, and Rosé Pine Dawn are light. Choose one under **Theme** in **Settings…**, in the command palette, or with a key bound to `theme.select:<theme>`. The window changes at once, and the app saves your choice as `theme` in `config.json`. **Settings…** is now also available on Linux. GitHub labels and syntax colors follow the theme.

The desktop app also fixes text and layout defects that existed before the themes:

- States, counts, links, times, and key hints are readable in every theme, also on a hovered or selected row.
- A long elapsed time, such as "396 h 19 min", is no longer cut.
- The filter of **Tasks** shows its clear button only when it has text.
- The statistics cards have equal heights, and chart labels sit on their grid lines, bars, and days.
- The first lines of table rows align in **Tasks**, **Running**, **Stalled**, and **Workers**.
- A modified file has the same amber mark in the diff and in the walkthrough.
- The focus ring follows the theme.
- A menu opens with the current choice in view.
