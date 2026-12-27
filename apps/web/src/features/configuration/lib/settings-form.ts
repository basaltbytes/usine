import { WebPages } from "@usine/core/configuration";
import { UpgradeMode } from "@usine/core/upgrade";
import { upgradeCopy } from "~/features/configuration/strings";

/** What `settings.ci_poll_interval` does, for the Settings form and page. */
export const ciPollIntervalEffect =
  "Seconds between the starts of two checks of the CI of pull requests that wait for it.";

export const settingsFormFields = [
  {
    path: "settings.supervisor_event_turns_per_day",
    label: "Supervisor event turns per day",
    kind: "number",
    description: "Maximum turns that rules can queue each UTC day. Leave blank for no limit.",
  },
  {
    path: "settings.ci_poll_interval",
    label: "CI poll interval (seconds)",
    kind: "number",
    description: ciPollIntervalEffect,
  },
  {
    path: "settings.max_children",
    label: "Maximum child sessions",
    kind: "number",
    description: "Maximum child sessions per attempt. Starting one more fails the attempt.",
  },
  {
    path: "settings.max_attempt_minutes",
    label: "Attempt limit (minutes)",
    kind: "number",
    description:
      "Minutes an attempt may run before the runaway guard fails it. Leave blank for no ceiling.",
  },
  {
    path: "settings.max_attempt_tokens",
    label: "Attempt token limit",
    kind: "number",
    description: "Tokens per attempt, all its sessions combined. Leave blank for no ceiling.",
  },
  {
    path: "settings.max_background_wait_minutes",
    label: "Background wait limit (minutes)",
    kind: "number",
    description:
      "Minutes a child that answered waits for its background tasks to start a turn. Then it returns its answer and its background tasks stop. An idle Claude Code child that starts no turn for a message fails after the same time. Leave blank for no limit.",
  },
  {
    path: "settings.max_reattach_minutes",
    label: "Reconnect limit (minutes)",
    kind: "number",
    description:
      "Minutes usine tries to reconnect to an attempt after a restart while its worker, the worker's provider, or GitHub can't be reached. Then the attempt fails. Leave blank for no limit.",
  },
  {
    path: "settings.output_retention_days",
    label: "Output retention (days)",
    kind: "number",
    description:
      "Days after an issue or pull request closes before usine removes the content of its step outputs. Leave blank to keep all content.",
  },
  {
    path: "settings.upgrade_channel",
    label: "Upgrade channel",
    labeledOptions: Object.entries(upgradeCopy.names).map(([value, label]) => ({ value, label })),
    description: "npm channel used to check for upgrades.",
  },
  {
    path: "settings.upgrade_mode",
    label: "Upgrade mode",
    options: UpgradeMode.literals,
    description: "Disable upgrade checks, propose upgrades, or install automatically.",
  },
  {
    path: "settings.web_pages",
    label: "Web pages",
    options: WebPages.literals,
    description:
      "Show every page, or only Overview, boards, tasks, runs, and loops. With essential, this page is hidden: run usine config edit settings instance to change it back.",
  },
  {
    path: "operator",
    label: "Operator GitHub login",
    description:
      "The login recorded on approvals and messages, and the only login that can answer an ask on GitHub.",
  },
] as const;
