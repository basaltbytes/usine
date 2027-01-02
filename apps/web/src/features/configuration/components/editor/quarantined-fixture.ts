// knip loads this file through vitest.config.ts before the packages are built, so import no workspace package.

/** The stored text of the quarantined loop `ghost`, which still declares `outcome_labels`. */
export const quarantinedLoopText =
  '---\ntrigger:\n  on: issue\n  if: "true"\nagent: developer\noutcome_labels:\n  - review\n---\nImplement.\n';

/** The message that quarantines the loop `ghost`. */
export const quarantinedLoopMessage =
  "outcome_labels was removed. Declare the loop's successful ends in labels.outcomes, each with its when text and label changes";
