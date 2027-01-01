import { defineRule, type ESTree } from "@oxlint/plugins";
import { basename } from "node:path";

const COPY_FILES = new Set(["strings.ts", "messages.ts", "settings-form.ts"]);
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

type BannedRule = Readonly<{
  readonly pattern: RegExp;
  readonly suggestion: string;
}>;

const PERSONIFICATION_RULES: ReadonlyArray<BannedRule> = [
  {
    pattern: /\bships with\b/iu,
    suggestion: "Use 'Bundled' or 'Included' instead of 'ships with'.",
  },
  {
    pattern: /\blives in\b/iu,
    suggestion:
      "State where the value is stored (for example, 'set in .env') instead of 'lives in'.",
  },
  {
    pattern: /\bacts on\b/iu,
    suggestion: "Name the account or identity directly instead of 'acts on'.",
  },
  {
    pattern: /\bby itself\b/iu,
    suggestion: "Use 'automatically' instead of 'by itself'.",
  },
  {
    pattern: /\b(?:does not|doesn't|doesn’t) hold\b/iu,
    suggestion: "Use a plain verb such as 'has' or 'contains' instead of 'hold'.",
  },
  {
    pattern: /\bstill holds?\b/iu,
    suggestion: "Use a plain verb such as 'still has' or 'retains' instead of 'hold'.",
  },
  {
    pattern: /\btakes no new\b/iu,
    suggestion: "State the effect directly (for example, 'no new attempts start').",
  },
  {
    pattern: /\bsince this page read\b/iu,
    suggestion: "Write 'Changed on the server' instead of personifying the page.",
  },
  {
    pattern: /\bthe runaway guard fails it\b/iu,
    suggestion: "State the limit directly (for example, 'Max runtime per attempt').",
  },
];

const SLOP_BUZZWORD =
  /\b(delve|delves|delving|tapestry|testament|pivotal|crucial|intricate|intricacies|meticulous|meticulously|bolster|bolstered|underscore|underscores|multifaceted|foster|fostering|leverage|leveraging|utilize|utilizing|commence|facilitate|encompass|encompassing|paramount|groundbreaking|cutting-edge|game-changing|game-changer|transformative|revolutionize|revolutionise|seamless|seamlessly|harnessing|spearheading|showcasing|unprecedented|supercharge|streamline|empower|empowering|elevate)\b/iu;

const SLOP_FILLER =
  /\b(it's worth noting|it’s worth noting|it is worth noting|it's important to note|it’s important to note|it is important to note|rest assured|in today's|in today’s|at its core|when it comes to|unlock the power|bridge the gap|move the needle|take it to the next level|buckle up|without further ado)\b/iu;

const inMarkup = (node: ESTree.Node): boolean => {
  for (let current: ESTree.Node | null = node.parent; current !== null; current = current.parent) {
    if (current.type === "JSXExpressionContainer" || current.type === "JSXAttribute") return true;
    if (current.type === "Program") return false;
  }
  return false;
};

export const noSlopCopyRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow personified phrasing, literary verbs, and AI filler words in UI text (`strings.ts`, `messages.ts`, `settings-form.ts`, and JSX).",
    },
    messages: {
      personification:
        "Avoid personifying software with '{{phrase}}'. {{suggestion}} Follow the software-copy skill.",
      buzzword:
        "Avoid buzzword '{{phrase}}' in UI copy. Replace it with plain, specific app wording (see the software-copy skill).",
      filler:
        "Remove filler phrase '{{phrase}}' from UI copy and state the fact directly (see the software-copy skill).",
    },
  },
  createOnce(context) {
    let copyFile = false;
    let skipFile = false;

    const inspectText = (node: ESTree.Node, text: string | null) => {
      if (skipFile || text === null || text.length === 0) return;

      for (const rule of PERSONIFICATION_RULES) {
        const match = rule.pattern.exec(text);
        if (match !== null) {
          context.report({
            node,
            messageId: "personification",
            data: { phrase: match[0], suggestion: rule.suggestion },
          });
          return;
        }
      }

      const buzzword = SLOP_BUZZWORD.exec(text);
      if (buzzword !== null) {
        context.report({
          node,
          messageId: "buzzword",
          data: { phrase: buzzword[0] },
        });
        return;
      }

      const filler = SLOP_FILLER.exec(text);
      if (filler !== null) {
        context.report({
          node,
          messageId: "filler",
          data: { phrase: filler[0] },
        });
      }
    };

    const checkExpression = (node: ESTree.Node, text: string | null) => {
      if (copyFile || inMarkup(node)) inspectText(node, text);
    };

    return {
      before() {
        skipFile = TEST_FILE.test(context.filename);
        copyFile = !skipFile && COPY_FILES.has(basename(context.filename));
      },
      JSXText(node) {
        inspectText(node, node.value);
      },
      Literal(node) {
        if (typeof node.value === "string") checkExpression(node, node.value);
      },
      TemplateElement(node) {
        checkExpression(node, node.value.cooked);
      },
    };
  },
});
