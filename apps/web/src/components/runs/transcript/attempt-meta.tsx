import type { BrainView } from "@usine/api/brain";
import { usePoolLabel } from "~/lib/configuration/capabilities";
import { CaretRightIcon } from "@phosphor-icons/react";
import { DateTime, Option } from "effect";
import { HarnessName } from "~/components/harness-name";
import { Markdown } from "~/components/markdown";
import { Meta } from "~/components/runs/transcript/meta";
import { Value } from "~/components/runs/transcript/value";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "~/components/ui/collapsible";
import type { Chapter } from "~/lib/runs/transcript/document/model";
import { childPromptLabel } from "~/lib/runs/strings";
import { dayLabel, windowLabel } from "~/lib/strings";

type AttemptMetaProps = {
  readonly chapter: Chapter;
  readonly runTask: string;
};

type ModelValueProps = { readonly brain: BrainView };

/** A brain's model, then the label of each option that it sets. */
const ModelValue = ({ brain }: ModelValueProps) => (
  <>
    <Value>{brain.model}</Value>
    {brain.options.map(({ id, valueLabel }) => (
      <span key={id}>, {valueLabel}</span>
    ))}
  </>
);

export const AttemptMeta = ({ chapter, runTask }: AttemptMetaProps) => {
  const poolLabel = usePoolLabel();
  const attempt = Option.getOrUndefined(chapter.attempt);
  const parent = chapter.sessions.find(({ session }) => session._tag === "ParentSession");
  const parentModel =
    chapter.parent._tag === "Model"
      ? Option.some(chapter.parent.model)
      : Option.fromNullishOr(parent?.session.brain.model);
  const children = [
    ...new Map(
      chapter.sessions
        .filter(({ session }) => session._tag === "ChildSession")
        .map(({ session }) => [
          JSON.stringify([
            session.agent,
            session.brain.harness,
            session.brain.model,
            session.brain.options,
          ]),
          session,
        ]),
    ).values(),
  ];
  return (
    <div className="space-y-1">
      <p className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
        {attempt !== undefined && <Meta label="Worker" value={<Value>{attempt.worker}</Value>} />}
        {Option.match(parentModel, {
          onNone: () => null,
          onSome: (model) => (
            <Meta
              label={
                parent === undefined ? (
                  "Parent model"
                ) : (
                  <>
                    Parent on <HarnessName harness={parent.session.brain.harness} />,
                  </>
                )
              }
              value={<Value>{model}</Value>}
            />
          ),
        })}
        {children.map((child) => (
          <Meta
            key={child.id}
            label={
              <>
                Child {child.agent} on <HarnessName harness={child.brain.harness} />,
              </>
            }
            value={<ModelValue brain={child.brain} />}
          />
        ))}
        {children.length === 0 && attempt !== undefined && (
          <Meta
            label={
              <>
                Agent {attempt.agent} on <HarnessName harness={attempt.brain.harness} />,
              </>
            }
            value={<ModelValue brain={attempt.brain} />}
          />
        )}
        {chapter.meters.map((meter) =>
          Option.match(poolLabel(meter.pool), {
            onNone: () => null,
            onSome: (label) => (
              <Meta
                key={meter.pool}
                label={label}
                value={meter.windows
                  .map((window) =>
                    [
                      `${window.usedPercent}%`,
                      Option.match(window.windowDurationMinutes, {
                        onNone: () => "used",
                        onSome: (minutes) => `of ${windowLabel(minutes)} window`,
                      }),
                      Option.match(window.resetsAt, {
                        onNone: () => "",
                        onSome: (resets) => `, resets ${resets.pipe(DateTime.toDate, dayLabel)}`,
                      }),
                    ].join(" "),
                  )
                  .join("; ")
                  .replace(/ ,/gu, ",")}
              />
            ),
          }),
        )}
        {attempt?.operatorIntervened === true && <Meta label="Operator intervened" />}
      </p>
      {chapter.sessions.map(({ session, prompt }) =>
        session._tag === "ChildSession" && Option.isSome(prompt) ? (
          <Collapsible key={session.id}>
            <CollapsibleTrigger
              render={
                <Button
                  tone="muted"
                  variant="ghost"
                  size="detail"
                  className="-mx-2 max-w-full justify-start text-left whitespace-normal data-[panel-open]:[&_svg]:rotate-90"
                />
              }
            >
              <CaretRightIcon aria-hidden="true" className="shrink-0" />
              <span className="wrap-anywhere">{childPromptLabel(session.agent, session.id)}</span>
            </CollapsibleTrigger>
            <CollapsibleContent className="pt-1">
              <p className="text-sm whitespace-pre-wrap wrap-anywhere">{prompt.value}</p>
            </CollapsibleContent>
          </Collapsible>
        ) : null,
      )}
      {attempt !== undefined && attempt.task !== runTask && (
        <Collapsible>
          <CollapsibleTrigger
            render={
              <Button
                tone="muted"
                variant="ghost"
                size="metadata"
                className="-mx-2 data-[panel-open]:[&_svg]:rotate-90"
              />
            }
          >
            <CaretRightIcon aria-hidden="true" />
            Task used by this attempt
          </CollapsibleTrigger>
          <CollapsibleContent className="pt-1">
            <Markdown className="text-sm">{attempt.task}</Markdown>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
};
