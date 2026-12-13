import type { ReactNode } from "react";

type SectionHeadingProps = {
  readonly id: string;
  readonly title: string;
  readonly count: number;
};

export const SectionHeading = ({ id, title, count }: SectionHeadingProps) => (
  <h2 id={id} className="flex items-baseline gap-2">
    <span className="text-lg font-semibold">{title}</span>
    <span className="text-sm text-muted-foreground tabular-nums">{count}</span>
  </h2>
);

type SectionEmptyProps = {
  readonly title: string;
  readonly children: ReactNode;
};

export const SectionEmpty = ({ title, children }: SectionEmptyProps) => (
  <div className="flex max-w-prose flex-col gap-1 border-t py-3">
    <p className="font-medium">{title}</p>
    <p className="text-muted-foreground">{children}</p>
  </div>
);
