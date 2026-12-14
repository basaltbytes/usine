# AI Elements

Confirmation, CodeBlock, Terminal and the shared clipboard control are adapted from
[Vercel AI Elements](https://github.com/vercel/ai-elements/tree/6a9d5b1822ffb10bba4bd97175f01edd7d8651cd/packages/elements/src)
at commit `6a9d5b1822ffb10bba4bd97175f01edd7d8651cd`. The upstream Apache 2.0
copyright and license notice is retained in [LICENSE](LICENSE).

Source files: [confirmation.tsx](https://github.com/vercel/ai-elements/blob/6a9d5b1822ffb10bba4bd97175f01edd7d8651cd/packages/elements/src/confirmation.tsx),
[code-block.tsx](https://github.com/vercel/ai-elements/blob/6a9d5b1822ffb10bba4bd97175f01edd7d8651cd/packages/elements/src/code-block.tsx),
and [terminal.tsx](https://github.com/vercel/ai-elements/blob/6a9d5b1822ffb10bba4bd97175f01edd7d8651cd/packages/elements/src/terminal.tsx).

Run transcripts and conversations use the [shadcn Trace component](https://ui.shadcn.com/docs/components/base/trace)
for expandable tool calls. CodeBlock and Terminal use Base UI primitives, Phosphor
icons, and the app's theme for the source and output panels inside each call.

CodeBlock retains source text immediately while Shiki loads the selected grammar.
Only bash, diff, TypeScript and JSON grammars are imported; plain text needs no
highlighter. A CSS-variable theme uses the existing theme tokens. Each mounted
panel owns its highlighting result and disposes its highlighter after tokenizing.
This replaces the upstream global token cache, whose abbreviated source keys can
collide when two equally sized files differ only in the middle, and avoids retaining
every historical tool result. Async results apply only to the exact source and
language requested. Highlighting and clipboard failures remain visible to the reader.

`ansi-to-react` 6.2.6 publishes a CommonJS `exports.default` entry. The small
`ansi.cjs` bridge selects that declared export before ESM import, avoiding Vite 8's
different interpretation of a CommonJS default import. Vite prebundles this local
bridge for development; production builds bundle it normally.

Confirmation keeps the upstream composition (title, request, accepted, rejected,
actions, and action) for a supervisor's permission request. It takes three states,
requested, accepted, and rejected, instead of the AI SDK's tool part states, and
renders a bordered group, in the attention tone while the request waits, instead of
the upstream Alert.

Language selectors, terminal clearing and terminal live scrolling are omitted: these
panels display recorded tool activity, while MessageScroller owns the conversation's
scroll behavior.
