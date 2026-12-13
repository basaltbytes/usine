import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";

export function resolveVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference | ESTree.JSXIdentifier,
): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

export function importedName(node: ESTree.Node): string | null {
  if (node.type !== "ImportSpecifier") return null;
  return node.imported.type === "Identifier" ? node.imported.name : node.imported.value;
}
