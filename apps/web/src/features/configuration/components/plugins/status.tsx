import type { PluginPreflightView, PluginView } from "@usine/api/configuration";
import { StatusBadge } from "~/components/status-badge";
import { pluginCopy } from "~/features/configuration/strings";
import { dayTimeLabel } from "~/lib/strings";

type PluginStatusProps = { readonly plugin: Pick<PluginView, "load" | "running"> };

/** Shows how the server loaded a plugin and, for a loaded one, whether it runs. */
export const PluginStatus = ({ plugin }: PluginStatusProps) =>
  plugin.load === "Loaded" ? (
    <StatusBadge
      state={plugin.running ? "live" : "paused"}
      label={plugin.running ? pluginCopy.running : pluginCopy.stopped}
    />
  ) : (
    <StatusBadge state="Failed" label={pluginCopy.load[plugin.load]} />
  );

const outcomeState = {
  Passed: "Succeeded",
  Degraded: "Waiting",
  Failed: "Failed",
} as const;

type PluginPreflightStateProps = { readonly preflight: PluginPreflightView | null };

/** Shows the outcome of a plugin's last preflight and when it ended. */
export const PluginPreflightState = ({ preflight }: PluginPreflightStateProps) =>
  preflight === null ? (
    <span className="text-muted-foreground">{pluginCopy.notChecked}</span>
  ) : (
    <span className="inline-flex flex-wrap items-baseline gap-x-2">
      <StatusBadge
        state={outcomeState[preflight.outcome]}
        label={pluginCopy.outcome[preflight.outcome]}
      />
      <span className="font-mono text-xs text-muted-foreground tabular-nums">
        {dayTimeLabel(preflight.at)}
      </span>
    </span>
  );
