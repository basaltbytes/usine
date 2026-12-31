import { EffectMoment, GITHUB_LABELS } from "@usine/core/effect";
import { Schema } from "effect";
import type { FlowLoop, LabelEffect, MomentKind } from "~/features/configuration/lib/flow/model";
import { flowCopy } from "~/features/configuration/strings";
import { effectMoments } from "~/lib/strings";
import { Changes, MomentTitle } from "./moment";

type NamedMoment = { readonly kind: MomentKind | null; readonly title: string };

const isMoment = Schema.is(EffectMoment);

/** Returns the title of a moment of an effect, with the icon's kind when the Flow view has a row for it. */
const namedMoment = (selector: LabelEffect["on"][number]): NamedMoment => {
  if (selector.startsWith("outcome."))
    return { kind: "outcome", title: selector.slice("outcome.".length) };
  switch (selector) {
    case "start":
    case "question":
    case "blocked":
      return { kind: selector, title: flowCopy.moments[selector].title };
    case "ci_green":
      return { kind: "green", title: flowCopy.moments.green.title };
    default:
      return { kind: null, title: isMoment(selector) ? effectMoments[selector] : selector };
  }
};

type LabelEffectsProps = { readonly loop: FlowLoop };

/**
 * The loop's `github.labels` effects, one line for each of their moments, with the target and the
 * labels. They are read-only: the loop's text editor changes them.
 */
export const LabelEffects = ({ loop }: LabelEffectsProps) => (
  <section aria-label={GITHUB_LABELS} className="flex min-w-0 flex-col gap-1">
    <h4 className="font-mono text-xs text-muted-foreground">{GITHUB_LABELS}</h4>
    <ul className="flex flex-col">
      {loop.effects.flatMap((effect) =>
        effect.on.map((selector) => (
          <li
            key={`${effect.index}:${selector}`}
            className="flex min-h-8 items-start gap-3 py-2 text-xs leading-4"
          >
            <MomentTitle
              loop={loop}
              {...namedMoment(selector)}
              target={effect.target}
              className="w-52 shrink-0"
            />
            <Changes change={effect} />
          </li>
        )),
      )}
    </ul>
  </section>
);
