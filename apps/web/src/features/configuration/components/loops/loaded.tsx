import { WarningIcon } from "@phosphor-icons/react";
import { Schema } from "effect";
import type {
  ConfigurationView,
  LoopFileView,
  LoopSelectorView,
} from "@usine/orchestrator/operator";
import { ErrorAlert } from "~/components/error-alert";
import { LoopFacts } from "~/features/configuration/components/loops/facts";
import { type PauseLoop } from "~/features/configuration/components/loops/list";
import { interpolations, PromptMarkdown } from "~/features/configuration/components/prompt";
import {
  DetailColumns,
  DetailSection,
  Frontmatter,
} from "~/features/configuration/components/section";
import { plural, triggerConditionEntries } from "~/features/configuration/strings";

const triggerEntries = (loop: LoopFileView): ReadonlyArray<readonly [string, string]> => [
  ["on", loop.stream],
  ...triggerConditionEntries(loop),
  ...(loop.backfill === null ? [] : [["backfill", String(loop.backfill)] as const]),
  ...Object.entries(loop.settings).map(
    ([key, value]) =>
      [key, Schema.is(Schema.String)(value) ? value : JSON.stringify(value)] as const,
  ),
];

const selectorEntries = ({
  repos,
  tags,
}: LoopSelectorView): ReadonlyArray<readonly [string, string]> => [
  ...(repos === null ? [] : [["repos", repos.join(", ")] as const]),
  ...(tags === null ? [] : [["tags", tags.join(", ")] as const]),
];

type LoadedLoopProps = {
  readonly loop: LoopFileView;
  readonly configuration: ConfigurationView;
  readonly pause: PauseLoop | null;
};

export const LoadedLoop = ({ loop, configuration, pause }: LoadedLoopProps) => {
  const expressions = interpolations(loop.prompt).length;
  return (
    <>
      {pause?.isError === true && <ErrorAlert message={pause.error.message} />}
      <DetailColumns facts={<LoopFacts loop={loop} configuration={configuration} />}>
        <DetailSection title="Trigger">
          <Frontmatter entries={triggerEntries(loop)} />
          {loop.undeclaredLabels.length > 0 && (
            <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
              <WarningIcon weight="fill" className="mt-0.5 size-3 shrink-0 text-warning" />
              <span>
                Trigger uses{" "}
                {loop.undeclaredLabels.length === 1 ? "an undeclared label" : "undeclared labels"}:{" "}
                {loop.undeclaredLabels.join(", ")}. usine creates only declared labels; declare one
                in the Flow view.
              </span>
            </p>
          )}
        </DetailSection>
        <DetailSection title="Selector">
          {loop.selector === null ? (
            <p className="text-muted-foreground">No selector: every registered repository</p>
          ) : (
            <Frontmatter entries={selectorEntries(loop.selector)} />
          )}
        </DetailSection>
        <DetailSection
          title="Prompt"
          aside={
            expressions === 0
              ? "Same text for every run"
              : `${plural(expressions, "outlined expression")} filled in from each item`
          }
        >
          <PromptMarkdown template={loop.prompt} />
        </DetailSection>
      </DetailColumns>
    </>
  );
};
