import { loopParams } from "~/lib/configuration/loops";
import { Link } from "@tanstack/react-router";
import { useId, type ReactNode } from "react";
import { NotLoaded } from "~/features/configuration/components/section";
import { shortName } from "~/features/configuration/lib/flow/model";
import { flowCopy } from "~/features/configuration/strings";

type StripProps = {
  readonly title: string;
  readonly description?: string;
  readonly children: ReactNode;
};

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

type ScheduleStripProps = {
  readonly project: string;
  readonly loops: ReadonlyArray<string>;
};

/** The project's schedule loops by name. They change no labels, so the canvas has no node for them. */
export const ScheduleStrip = ({ project, loops }: ScheduleStripProps) => (
  <Strip title={flowCopy.schedules.title} description={flowCopy.schedules.description}>
    <ul className="flex flex-wrap gap-x-5 gap-y-1">
      {loops.map((loop) => (
        <li key={loop}>
          <Link
            to="/projects/$project/loops/$loop"
            params={loopParams(loop, project)}
            className="font-mono text-sm text-primary hover:underline"
          >
            {shortName(loop)}
          </Link>
        </li>
      ))}
    </ul>
  </Strip>
);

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
