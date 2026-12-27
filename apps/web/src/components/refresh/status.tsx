import { useContext } from "react";
import { useNow } from "~/hooks/use-now";
import { refreshCopy } from "~/lib/strings";
import { RefreshContext } from "./provider";
import { TextTooltip } from "~/components/text-tooltip";
import { cn } from "~/lib/utils";

/** Returns what is wrong with the page's reads now: no live updates, or reads that keep failing. */
const useRefreshWarnings = (): ReadonlyArray<string> => {
  const { sources, connection } = useContext(RefreshContext);
  const now = useNow(1_000);
  if (sources.length === 0) return [];
  const failed = [
    ...new Set(
      sources
        .filter(({ failedSince }) => failedSince !== null && now - failedSince > 60_000)
        .map(({ label }) => label),
    ),
  ];
  return [
    ...(connection === "disconnected" ? [refreshCopy.disconnected] : []),
    ...(failed.length > 0 ? [refreshCopy.failed(failed.join(", "))] : []),
  ];
};

/** Renders what is wrong with the page's reads as one line, and nothing while they work. */
export const RefreshWarnings = () => {
  const warnings = useRefreshWarnings();
  return warnings.length === 0 ? null : (
    <p role="status" className="text-xs text-muted-foreground">
      {warnings.join(" ")}
    </p>
  );
};

type RefreshStatusProps = {
  /** Replaces the full width, for a status on the same line as other content. */
  readonly className?: string | undefined;
};

/** Renders the time of the page's last successful read, and what is wrong with its reads. */
export const RefreshStatus = ({ className }: RefreshStatusProps) => {
  const { sources } = useContext(RefreshContext);
  const warnings = useRefreshWarnings();
  if (sources.length === 0) return null;
  const successful = sources.map((source) => source.updatedAt).filter((time) => time > 0);
  const updatedAt = successful.length === 0 ? 0 : Math.max(...successful);
  return (
    <p
      className={cn("w-full text-xs text-muted-foreground", className)}
      aria-label={refreshCopy.label}
    >
      {updatedAt === 0 ? (
        refreshCopy.waiting
      ) : (
        <>
          {refreshCopy.label}{" "}
          <TextTooltip text={new Date(updatedAt).toLocaleString()}>
            <time dateTime={new Date(updatedAt).toISOString()} className="font-mono tabular-nums">
              {new Date(updatedAt).toLocaleTimeString()}
            </time>
          </TextTooltip>
        </>
      )}
      {warnings.length > 0 && <span role="status"> · {warnings.join(" ")}</span>}
    </p>
  );
};
