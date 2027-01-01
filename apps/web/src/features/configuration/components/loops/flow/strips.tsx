import type { LoopFileView } from "@usine/api/configuration";
import { loopParams } from "~/lib/configuration/loops";
import { Link } from "@tanstack/react-router";
import { useId, type ReactNode } from "react";
import { NotLoaded } from "~/features/configuration/components/section";
import { shortName, type FlowLoop } from "~/features/configuration/lib/flow/model";
import { flowCopy } from "~/features/configuration/strings";
import { StreamMarks } from "./item-kind";

type StripHeading = { readonly title: string; readonly description?: string };

type StripProps = StripHeading & { readonly children: ReactNode };

const Strip = ({ title, description, children }: StripProps) => {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <header className="flex flex-wrap items-baseline gap-x-3">
        <h2 id={id} className="text-md font-semibold">
          {title}
        </h2>
        {description !== undefined && (
          <p className="text-xs text-muted-foreground">{description}</p>
        )}
      </header>
      {children}
    </section>
  );
};

type LoopStripProps = {
  readonly project: string;
  readonly loops: ReadonlyArray<
    Pick<FlowLoop, "name" | "stream" | "kind"> & Pick<LoopFileView, "paused">
  >;
  /** What the loops have in common. Without it, each loop shows the name of its stream. */
  readonly heading?: StripHeading;
};

/** Loops that change no labels, so the canvas has no node for them. */
export const LoopStrip = ({ project, loops, heading }: LoopStripProps) => {
  const list = (
    <ul className="flex flex-wrap gap-x-5 gap-y-1">
      {loops.map(({ name, stream, kind, paused }) => (
        <li key={name} className="flex flex-wrap items-baseline gap-x-2 text-xs">
          <span className="flex gap-1 self-center text-muted-foreground empty:hidden">
            <StreamMarks stream={stream} kind={kind} />
          </span>
          <Link
            to="/projects/$project/loops/$loop"
            params={loopParams(name, project)}
            className="font-mono text-sm text-primary hover:underline"
          >
            {shortName(name)}
          </Link>
          {heading === undefined && (
            <span className="font-mono text-muted-foreground">{stream}</span>
          )}
          {paused && <span className="text-muted-foreground">{flowCopy.paused}</span>}
        </li>
      ))}
    </ul>
  );
  return heading === undefined ? list : <Strip {...heading}>{list}</Strip>;
};

export type QuarantinedNode = {
  /** The name that the loop's page has. */
  readonly name: string;
  readonly message: string;
};

type QuarantinedStripProps = {
  readonly project: string;
  readonly loops: ReadonlyArray<QuarantinedNode>;
};

/** The project's loops that didn't load, each with its error. They have no rows. */
export const QuarantinedStrip = ({ project, loops }: QuarantinedStripProps) => (
  <Strip title={flowCopy.quarantined.title} description={flowCopy.quarantined.consequence}>
    <ul className="flex flex-wrap gap-3">
      {loops.map(({ name, message }) => (
        <li
          key={name}
          className="flex w-84 flex-col gap-1.5 rounded-lg border border-destructive/40 bg-popover px-3 py-2.5 shadow-raised"
        >
          <span className="flex items-center gap-2">
            <Link
              to="/projects/$project/loops/$loop"
              params={loopParams(name, project)}
              className="min-w-0 truncate font-mono text-sm font-medium text-primary hover:underline"
            >
              {shortName(name)}
            </Link>
            <span className="ml-auto shrink-0">
              <NotLoaded />
            </span>
          </span>
          <p className="line-clamp-4 text-xs text-destructive wrap-anywhere">{message}</p>
        </li>
      ))}
    </ul>
  </Strip>
);
