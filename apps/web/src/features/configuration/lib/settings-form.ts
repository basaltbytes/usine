import { WebPages } from "@usine/core/configuration";
import { RepositoryTrustMode } from "@usine/core/attempt/trust";
import { UpgradeMode } from "@usine/core/upgrade";
import { upgradeCopy } from "~/features/configuration/strings";

/** What `settings.ci_poll_interval` does, for the Settings form and page. */
export const ciPollIntervalEffect = "Seconds between CI status checks.";

export const settingsFormFields = [
  {
    path: "settings.supervisor_event_turns_per_day",
    label: "Supervisor event turns per day",
    kind: "number",
    description: "Max rule-triggered turns per UTC day. Blank for no limit.",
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
    description: "Per attempt. Exceeding this fails the attempt.",
  },
  {
    path: "settings.max_attempt_minutes",
    label: "Attempt limit (minutes)",
    kind: "number",
    description: "Max runtime per attempt. Blank for no limit.",
  },
  {
    path: "settings.max_attempt_tokens",
    label: "Attempt token limit",
    kind: "number",
    description: "Total tokens across all sessions in an attempt. Blank for no limit.",
  },
  {
    path: "settings.max_background_wait_minutes",
    label: "Background wait limit (minutes)",
    kind: "number",
    description:
      "Max wait for background tasks or an idle Claude Code session. Blank for no limit.",
  },
  {
    path: "settings.max_reattach_minutes",
    label: "Reconnect limit (minutes)",
    kind: "number",
    description:
      "Max reconnect time after a restart before failing the attempt. Blank for no limit.",
  },
  {
    path: "settings.repository_trust",
    label: "Repository trust",
    options: RepositoryTrustMode.literals,
    defaultOption: "members",
    description: "Checkouts whose own instructions, skills, and hooks are loaded.",
  },
  {
    path: "settings.output_retention_days",
    label: "Output retention (days)",
    kind: "number",
    description: "Days to keep step output content after an item closes. Blank to keep all.",
  },
  {
    path: "settings.upgrade_channel",
    label: "Upgrade channel",
    labeledOptions: Object.entries(upgradeCopy.names).map(([value, label]) => ({ value, label })),
    description: "Release channel for server upgrades.",
  },
  {
    path: "settings.upgrade_mode",
    label: "Upgrade mode",
    options: UpgradeMode.literals,
    description: "Off, propose upgrades, or install automatically.",
  },
  {
    path: "settings.web_pages",
    label: "Web pages",
    options: WebPages.literals,
    description:
      "Essential hides this page. Run usine config edit settings instance to restore all pages.",
  },
  {
    path: "operator",
    label: "Operator GitHub login",
    description: "GitHub username for UI approvals, messages, and GitHub replies.",
  },
] as const;
