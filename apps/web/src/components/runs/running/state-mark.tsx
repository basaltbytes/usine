import { UsineMark } from "~/components/usine-mark";
import type { RunningRow } from "~/lib/runs/running";
import { cn } from "~/lib/utils";

type StateMarkProps = Pick<RunningRow, "status">;

/** The state of a run in the sidebar: the usine mark while an agent works, else a dot. */
export const StateMark = ({ status }: StateMarkProps) =>
  status === "running" ? (
    <UsineMark running className="size-3 text-run-active" />
  ) : (
    <span
      aria-hidden="true"
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        status === "failed" ? "bg-run-failed" : "bg-needs-you",
      )}
    />
  );

/** A `StateMark` in the 16px box of an icon. */
export const StateGlyph = ({ status }: StateMarkProps) => (
  <span className="flex size-4 shrink-0 items-center justify-center">
    <StateMark status={status} />
  </span>
);
