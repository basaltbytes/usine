import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";
import { importedName, resolveVariable } from "../shared/scope.ts";

// On these elements `title` names the embedded content for assistive technology.
const NAMED_BY_TITLE = new Set(["embed", "frame", "iframe", "math", "object"]);

function forwardsTitle(source: SourceCode, name: ESTree.JSXOpeningElement["name"]): boolean {
  if (name.type === "JSXIdentifier" && /^[a-z]/u.test(name.name)) {
    return !NAMED_BY_TITLE.has(name.name);
  }

  const local = name.type === "JSXMemberExpression" ? name.object : name;
  if (local.type !== "JSXIdentifier") return false;
  const binding = resolveVariable(source, local)?.defs[0];
  if (binding?.type !== "ImportBinding" || binding.parent?.type !== "ImportDeclaration")
    return false;
  const path = binding.parent.source.value;
  const component =
    name.type === "JSXMemberExpression" ? name.property.name : importedName(binding.node);
  // CommandDialog renders its title as a dialog heading.
  return (
    (path.startsWith("~/components/ui/") && component !== "CommandDialog") ||
    (path === "~/components/fill-cell" && component === "FillCell")
  );
}

export const noNativeTitleTooltipRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow the native title tooltip on DOM elements and registry components.",
    },
    messages: {
      title:
        "Replace the `title` attribute with `TextTooltip` from `~/components/text-tooltip`, or with `Tooltip` from `~/components/ui/tooltip`. If the element already shows the full text, remove `title`.",
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        for (const attribute of node.attributes) {
          if (attribute.type !== "JSXAttribute") continue;
          if (attribute.name.type === "JSXIdentifier" && attribute.name.name === "title") {
            if (forwardsTitle(context.sourceCode, node.name)) {
              context.report({ node: attribute, messageId: "title" });
            }
          }
        }
      },
    };
  },
});
