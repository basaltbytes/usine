# Domain docs

## Read before exploring

- `CONTEXT.md` at the repo root: the domain glossary.
- `docs/adr/`: the ADRs for the area you work in.
- `docs/architecture/index.mdx`: the map of what is built and where it is in the tree.

If a file doesn't exist, continue without flagging it or suggesting that someone create it. The `/domain-modeling` skill creates these files when terms or decisions are resolved.

## File structure

Single-context repo:

```
/
├── CONTEXT.md
└── docs/adr/
```

## Use glossary terms

In your output (issue titles, refactor proposals, hypotheses, test names), name domain concepts with the terms in `CONTEXT.md`.

If the concept isn't in the glossary, use a plain word for it and note the gap for `/domain-modeling`.

## ADRs that a change contradicts

Follow the ADR rule in `AGENTS.md`: rewrite the ADR as the current decision and its reasons, or delete it. Never append a dated section.
