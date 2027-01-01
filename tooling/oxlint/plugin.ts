import { noManualMemoRule } from "./rules/no-manual-memo.ts";
import { noUnreasonedEffectRule } from "./rules/no-unreasoned-effect.ts";
import { requireReactDisableReasonRule } from "./rules/require-react-disable-reason.ts";
import { eslintCompatPlugin } from "@oxlint/plugins";

import { noChainedTypeAssertionsRule } from "./rules/no-chained-type-assertions.ts";
import { noConditionalEmptyObjectSpreadRule } from "./rules/no-conditional-empty-object-spread.ts";
import { noEffectRunSyncRule } from "./rules/no-effect-run-sync.ts";
import { noEmDashCopyRule } from "./rules/no-em-dash-copy.ts";
import { noSlopCopyRule } from "./rules/no-slop-copy.ts";
import { noKnownValueWideningRule } from "./rules/no-known-value-widening.ts";
import { noModuleMockingRule } from "./rules/no-module-mocking.ts";
import { noNativeTitleTooltipRule } from "./rules/no-native-title-tooltip.ts";
import { noObjectParametersRule } from "./rules/no-object-parameters.ts";
import { noOutsetStateIndicatorsRule } from "./rules/no-outset-state-indicators.ts";
import { noRawResizeObserverRule } from "./rules/no-raw-resize-observer.ts";
import { noReflectApplyRule } from "./rules/no-reflect-apply.ts";
import { noReflectGetRule } from "./rules/no-reflect-get.ts";
import { noRuntimeTypeofRule } from "./rules/no-runtime-typeof.ts";
import { noServiceConstructorImportsRule } from "./rules/no-service-constructor-imports.ts";
import { noForbiddenTermInSymbolNamesRule } from "./rules/no-shape-in-symbol-names.ts";
import { noUnknownParametersRule } from "./rules/no-unknown-parameters.ts";
import { noUnknownReturnsRule } from "./rules/no-unknown-returns.ts";
import { noUnknownTypeAliasesRule } from "./rules/no-unknown-type-aliases.ts";
import { noUnsafeDictionaryTypeRule } from "./rules/no-unsafe-dictionary-type.ts";
import { noWidenThenAssertRule } from "./rules/no-widen-then-assert.ts";
import { requireSafetyCommentForTypeAssertionRule } from "./rules/require-safety-comment-for-type-assertion.ts";
import { webImportDirectionRule } from "./rules/web-import-direction.ts";

/**
 * Local Oxlint rules, vendored from https://github.com/dmmulroy/anti-slop at upstream commit
 * 6d53855 (2026-08-18), including upstream's opt-in Effect rule. Local changes: oxfmt formatting
 * and knip-driven trims in shared/dictionary-types.ts. The usine/* rules are disabled for this
 * directory in .oxlintrc.json because the rule code uses the patterns they reject.
 */
const usinePlugin = eslintCompatPlugin({
  meta: { name: "usine" },
  rules: {
    "require-react-disable-reason": requireReactDisableReasonRule,
    "no-manual-memo": noManualMemoRule,
    "no-unreasoned-effect": noUnreasonedEffectRule,
    "web-import-direction": webImportDirectionRule,
    "no-effect-run-sync": noEffectRunSyncRule,
    "no-em-dash-copy": noEmDashCopyRule,
    "no-slop-copy": noSlopCopyRule,
    "no-native-title-tooltip": noNativeTitleTooltipRule,
    "no-outset-state-indicators": noOutsetStateIndicatorsRule,
    "no-raw-resize-observer": noRawResizeObserverRule,
    "no-chained-type-assertions": noChainedTypeAssertionsRule,
    "no-conditional-empty-object-spread": noConditionalEmptyObjectSpreadRule,
    "no-known-value-widening": noKnownValueWideningRule,
    "no-module-mocking": noModuleMockingRule,
    "no-object-parameters": noObjectParametersRule,
    "no-reflect-apply": noReflectApplyRule,
    "no-reflect-get": noReflectGetRule,
    "no-runtime-typeof": noRuntimeTypeofRule,
    "no-service-constructor-imports": noServiceConstructorImportsRule,
    "no-unsafe-dictionary-type": noUnsafeDictionaryTypeRule,
    "no-shape-in-symbol-names": noForbiddenTermInSymbolNamesRule,
    "no-unknown-parameters": noUnknownParametersRule,
    "no-unknown-returns": noUnknownReturnsRule,
    "no-unknown-type-aliases": noUnknownTypeAliasesRule,
    "no-widen-then-assert": noWidenThenAssertRule,
    "require-safety-comment-for-type-assertion": requireSafetyCommentForTypeAssertionRule,
  },
});

export default usinePlugin;
