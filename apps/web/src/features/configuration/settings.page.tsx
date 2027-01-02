import { ciPollIntervalEffect } from "~/features/configuration/lib/settings-form";
import {
  gitHubIdentityCopy,
  hintStatusCopy,
  settingsStatusTitle,
  supervisorCopy,
  repositoryTrustEffect,
  webPagesEffect,
} from "~/features/configuration/strings";
import { GitHubIdentity } from "~/features/configuration/components/github-identity";
import { SupervisorRules } from "~/features/configuration/components/rules";
import { entityKey } from "~/features/configuration/lib/entities";
import { useCanEditEntity } from "~/features/configuration/hooks/can-edit";
import type { ConfigurationView, SettingsView } from "@usine/api/configuration";
import type { ReactNode } from "react";
import { BrainLine } from "~/components/brain-line";
import { supervisorFieldsCopy } from "~/lib/configuration/strings";
import { ConfigurationPage } from "~/features/configuration/components/section";
import { SettingsGroup, type Setting } from "~/features/configuration/components/settings-group";

/** The group whose keys sit in a panel, like the supervisor's row in setup. The others are flat. */
const panelGroup = "Supervisor";

const unset = (text: string) => <span className="text-muted-foreground">{text}</span>;

const mono = (value: string | number) => <code className="font-mono text-xs">{value}</code>;

/**
 * The row that says which of the harness's own tools supervisor turns keep where they run.
 * `ownTools` is why the harness keeps all its own tools, or null when it lists only its read tools.
 */
const supervisorToolsRow = (
  placement: SettingsView["supervisorPlacement"],
  ownTools: string | null,
) => {
  if (placement === "host")
    return {
      key: supervisorCopy.toolsKey,
      value: supervisorCopy.hostTools,
      effect: supervisorCopy.hostToolsEffect,
    };
  return ownTools === null
    ? {
        key: supervisorCopy.toolsKey,
        value: supervisorCopy.readTools,
        effect: supervisorCopy.readToolsEffect,
      }
    : {
        key: supervisorCopy.toolsKey,
        value: supervisorCopy.ownTools,
        effect: supervisorFieldsCopy.ownToolsEffect.container(ownTools),
      };
};

/**
 * The supervisor's rows that report state instead of a stored value: its tools, and whether the
 * place it runs in is available.
 */
const supervisorStatus = (
  supervisor: NonNullable<SettingsView["supervisor"]>,
  placement: SettingsView["supervisorPlacement"],
): ReadonlyArray<Setting> => [
  supervisorToolsRow(placement, supervisor.ownTools),
  supervisor.unavailable === null
    ? {
        key: supervisorCopy.placementKey[placement],
        value: supervisorCopy.available,
        effect: supervisorCopy.availableEffect[placement],
      }
    : {
        key: supervisorCopy.placementKey[placement],
        value: unset(supervisorCopy.unavailable),
        effect: `${supervisor.unavailable}.`,
      },
];

const lastHint = (settings: SettingsView): Setting => ({
  key: hintStatusCopy.lastHint,
  value:
    settings.lastHintAt === null ? (
      unset(hintStatusCopy.never)
    ) : (
      <time dateTime={settings.lastHintAt}>{settings.lastHintAt}</time>
    ),
  effect: hintStatusCopy.hintEffect,
});

const gitHubIdentity: Setting = { key: gitHubIdentityCopy.title, value: <GitHubIdentity /> };

/** The rows that aren't fields of the form, for a member who gets the form. */
const status = (settings: SettingsView): ReadonlyArray<Setting> => [
  ...(settings.supervisor === null
    ? []
    : supervisorStatus(settings.supervisor, settings.supervisorPlacement)),
  lastHint(settings),
  gitHubIdentity,
];

const groups = (
  settings: SettingsView,
): ReadonlyArray<readonly [string, ReadonlyArray<Setting>]> => [
  [
    "CI",
    [
      {
        key: "settings.ci_poll_interval",
        value: mono(settings.ciPollInterval),
        effect: ciPollIntervalEffect,
      },
    ],
  ],
  [
    "Attempts",
    [
      {
        key: "settings.max_children",
        value: mono(settings.maxChildren),
        effect: "Per attempt. Exceeding this fails the attempt.",
      },
      {
        key: "settings.max_attempt_minutes",
        value:
          settings.maxAttemptMinutes === null ? unset("Not set") : mono(settings.maxAttemptMinutes),
        effect: settings.maxAttemptMinutes === null ? "No limit." : "Max runtime per attempt.",
      },
      {
        key: "settings.max_attempt_tokens",
        value:
          settings.maxAttemptTokens === null ? unset("Not set") : mono(settings.maxAttemptTokens),
        effect:
          settings.maxAttemptTokens === null
            ? "No limit."
            : "Total tokens across all sessions in an attempt.",
      },
      {
        key: "settings.max_background_wait_minutes",
        value:
          settings.maxBackgroundWaitMinutes === null
            ? unset("Not set")
            : mono(settings.maxBackgroundWaitMinutes),
        effect:
          settings.maxBackgroundWaitMinutes === null
            ? "No limit."
            : "Max wait for background tasks or an idle Claude Code session.",
      },
      {
        key: "settings.max_reattach_minutes",
        value:
          settings.maxReattachMinutes === null
            ? unset("Not set")
            : mono(settings.maxReattachMinutes),
        effect:
          settings.maxReattachMinutes === null
            ? "No limit."
            : "Max reconnect time after a restart.",
      },
      {
        key: "settings.allow_usage_credits",
        value: mono(String(settings.allowUsageCredits)),
        effect: settings.allowUsageCredits
          ? "Claude Code sessions continue on metered credits after the plan limit."
          : "Claude Code sessions pause at the plan limit until reset.",
      },
      {
        key: "settings.repository_trust",
        value: mono(settings.repositoryTrust),
        effect: repositoryTrustEffect[settings.repositoryTrust],
      },
    ],
  ],
  [
    "Step outputs",
    [
      {
        key: "settings.output_retention_days",
        value:
          settings.outputRetentionDays === null
            ? unset("Not set")
            : mono(settings.outputRetentionDays),
        effect:
          settings.outputRetentionDays === null
            ? "Kept forever."
            : "Days after close before removing step output content.",
      },
    ],
  ],
  [
    "Web UI",
    [
      {
        key: "settings.web_pages",
        value: mono(settings.webPages),
        effect: webPagesEffect[settings.webPages],
      },
    ],
  ],
  [
    panelGroup,
    settings.supervisor === null
      ? [
          {
            key: "settings.supervisor",
            value: unset(supervisorCopy.notConfigured),
            effect: supervisorCopy.unsetEffect,
          },
        ]
      : [
          {
            key: "settings.supervisor",
            value: <BrainLine brain={settings.supervisor} />,
            effect: supervisorCopy.effect,
          },
          ...supervisorStatus(settings.supervisor, settings.supervisorPlacement),
        ],
  ],
  [
    "Operator",
    [
      {
        key: "operator",
        value: settings.operator === null ? unset("Not set") : mono(settings.operator),
        effect:
          settings.operator === null
            ? "No approver recorded; UI messages show as local operator."
            : "GitHub username for UI approvals, messages, and GitHub replies.",
      },
    ],
  ],
  ["GitHub", [lastHint(settings), gitHubIdentity]],
  [
    "Tracing",
    settings.tracing === null
      ? [
          {
            key: "tracing.otlp_url",
            value: unset("Not set"),
            effect: "Disabled. Restart required to apply changes.",
          },
        ]
      : [
          {
            key: "tracing.otlp_url",
            value: mono(settings.tracing.otlpUrl),
            effect: "OTLP/HTTP protobuf endpoint. Restart required to apply changes.",
          },
          {
            key: "tracing.service_name",
            value: mono(settings.tracing.serviceName),
            effect: "Value for the service.name span attribute.",
          },
        ],
  ],
];

type SettingsPageProps = {
  readonly configuration: ConfigurationView;
  readonly children?: ReactNode;
};

const entity = entityKey("settings", "instance");

/**
 * The instance's Settings page. An instance admin gets the form of the settings entity, then the
 * state that isn't a field of it, then `children`. Another member gets `children`, then the
 * `settings`, `operator`, and `tracing` keys of `usine.yaml` and the GitHub plugin's last hint and
 * the GitHub identity to read, with defaults applied.
 */
export const SettingsPage = ({ configuration, children }: SettingsPageProps) => {
  const editable = useCanEditEntity(entity);
  return (
    <ConfigurationPage entity={entity} title="Settings" direct list>
      <div className="flex max-w-4xl flex-col gap-8 pt-2">
        {editable ? (
          <>
            <SupervisorRules configuration={configuration} />
            <SettingsGroup title={settingsStatusTitle} settings={status(configuration.settings)} />
            {children}
          </>
        ) : (
          <>
            {children}
            {groups(configuration.settings).map(([group, settings]) => (
              <SettingsGroup
                key={group}
                title={group}
                settings={settings}
                panel={group === panelGroup}
              />
            ))}
          </>
        )}
      </div>
    </ConfigurationPage>
  );
};
