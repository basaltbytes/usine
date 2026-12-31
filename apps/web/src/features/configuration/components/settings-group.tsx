import type { ReactNode } from "react";
import { cn } from "~/lib/utils";

export interface Setting {
  readonly key: string;
  readonly value: ReactNode;
  /** A one-sentence description of what the value does, if the row needs one. */
  readonly effect?: string;
}

type SettingsGroupProps = {
  readonly title: string;
  readonly settings: ReadonlyArray<Setting>;
  /** Puts the rows in a bordered panel instead of flat on the page. */
  readonly panel?: boolean;
};

export const SettingsGroup = ({ title, settings, panel = false }: SettingsGroupProps) => (
  <section className="flex flex-col gap-3">
    <h2 className="text-md font-semibold">{title}</h2>
    <dl className={panel ? "divide-y overflow-hidden rounded-lg border bg-card" : "border-t"}>
      {settings.map(({ key, value, effect }) => (
        <div
          key={key}
          className={cn(
            "grid gap-x-6 gap-y-1 py-3 sm:grid-cols-[16rem_minmax(0,1fr)]",
            panel ? "px-3" : "border-b",
          )}
        >
          <dt className="font-mono text-xs leading-5 text-muted-foreground">{key}</dt>
          <dd className="flex flex-col gap-0.5 wrap-anywhere">
            <span>{value}</span>
            {effect !== undefined && (
              <span className="text-xs text-muted-foreground">{effect}</span>
            )}
          </dd>
        </div>
      ))}
    </dl>
  </section>
);
