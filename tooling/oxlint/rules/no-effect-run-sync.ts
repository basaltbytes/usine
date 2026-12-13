import { defineRule } from "@oxlint/plugins";
import { importedName, resolveVariable } from "../shared/scope.ts";

const syncRunners = new Set(["runSync", "runSyncExit", "runSyncWith", "runSyncExitWith"]);

export const noEffectRunSyncRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Keep synchronous Effect runners out of package and server source files.",
    },
    messages: {
      runSync: "Compose the effect in the caller or use a synchronous API.",
    },
  },
  createOnce(context) {
    return {
      ImportSpecifier(node) {
        if (node.parent.source.value !== "effect/Effect") return;
        const name = importedName(node);
        if (name !== null && syncRunners.has(name)) {
          context.report({ node, messageId: "runSync" });
        }
      },
      MemberExpression(node) {
        const { object, property } = node;
        if (object.type !== "Identifier") return;
        const name = node.computed
          ? property.type === "Literal" && property.value
          : property.type === "Identifier" && property.name;
        if (typeof name !== "string" || !syncRunners.has(name)) return;

        const binding = resolveVariable(context.sourceCode, object)?.defs[0];
        if (binding === undefined) {
          if (object.name !== "Effect") return;
        } else {
          if (binding.type !== "ImportBinding" || binding.parent?.type !== "ImportDeclaration")
            return;
          const source = binding.parent.source.value;
          if (source === "effect") {
            if (importedName(binding.node) !== "Effect") return;
          } else if (
            source !== "effect/Effect" ||
            binding.node.type !== "ImportNamespaceSpecifier"
          ) {
            return;
          }
        }
        context.report({ node, messageId: "runSync" });
      },
    };
  },
});
