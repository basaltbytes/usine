import {
  supervisorCopy,
  webhookStatusCopy,
  webPagesEffect,
} from "~/features/configuration/strings";
import { entityKey } from "~/features/configuration/lib/entities";
import type { ConfigurationView, SettingsView } from "@usine/orchestrator/operator";
import type { ReactNode } from "react";
import { BrainLine } from "~/components/brain-line";
import { supervisorFieldsCopy } from "~/lib/configuration/strings";
import { ConfigurationPage } from "~/features/configuration/components/section";
import { cn } from "~/lib/utils";

interface Setting {
  readonly key: string;
  readonly value: ReactNode;
  /** A one-sentence description of what the value does. */
  readonly effect: string;
}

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
      effect: supervisorCopy.hostToolsEffect(ownTools !== null),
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

const groups = (
  settings: SettingsView,
): ReadonlyArray<readonly [string, ReadonlyArray<Setting>]> => [
  [
    "Polling",
    [
      {
        key: "settings.poll_interval",
        value: mono(settings.pollInterval),
        effect: "Seconds between the starts of two GitHub poll cycles.",
      },
    ],
  ],
  [
    "Attempts",
    [
      {
        key: "settings.max_children",
        value: mono(settings.maxChildren),
        effect: "Maximum child sessions per attempt. Starting one more fails the attempt.",
      },
      {
        key: "settings.max_attempt_minutes",
        value:
          settings.maxAttemptMinutes === null ? unset("Not set") : mono(settings.maxAttemptMinutes),
        effect:
          settings.maxAttemptMinutes === null
            ? "No wall-clock ceiling."
            : "Minutes an attempt may run before the runaway guard fails it.",
      },
      {
        key: "settings.max_attempt_tokens",
        value:
          settings.maxAttemptTokens === null ? unset("Not set") : mono(settings.maxAttemptTokens),
        effect:
          settings.maxAttemptTokens === null
            ? "No token ceiling."
            : "Tokens an attempt may use, all its sessions combined, before the runaway guard fails it.",
      },
      {
        key: "settings.max_background_wait_minutes",
        value:
          settings.maxBackgroundWaitMinutes === null
            ? unset("Not set")
            : mono(settings.maxBackgroundWaitMinutes),
        effect:
          settings.maxBackgroundWaitMinutes === null
            ? "A child that answers while its background tasks run waits for them without a limit."
            : "Minutes a child that answered waits for its background tasks to start a turn. Then it returns its answer and its background tasks stop.",
      },
      {
        key: "settings.allow_usage_credits",
        value: mono(String(settings.allowUsageCredits)),
        effect: settings.allowUsageCredits
          ? "Claude Code children keep working on usage credits after the plan's usage limit."
          : "A Claude Code child stops at its first request on usage credits, and the attempt waits for the plan limit to reset.",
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
          supervisorToolsRow(settings.supervisorPlacement, settings.supervisor.ownTools),
          settings.supervisor.unavailable === null
            ? {
                key: supervisorCopy.placementKey[settings.supervisorPlacement],
                value: supervisorCopy.available,
                effect: supervisorCopy.availableEffect[settings.supervisorPlacement],
              }
            : {
                key: supervisorCopy.placementKey[settings.supervisorPlacement],
                value: unset(supervisorCopy.unavailable),
                effect: `${settings.supervisor.unavailable}.`,
              },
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
            ? "Approvals from the UI record no approver; messages show as local operator."
            : "The GitHub login recorded on approvals and messages from the UI, and the only login that can answer an ask on GitHub.",
      },
    ],
  ],
  [
    "Webhooks",
    [
      {
        key: "webhooks.mode",
        value: mono(settings.webhooks),
        effect: webhookStatusCopy.mode[settings.webhooks],
      },
      {
        key: webhookStatusCopy.lastHint,
        value:
          settings.lastHintAt === null ? (
            unset(webhookStatusCopy.never)
          ) : (
            <time dateTime={settings.lastHintAt}>{settings.lastHintAt}</time>
          ),
        effect: webhookStatusCopy.hintEffect,
      },
      ...(settings.webhooksPublicUrl === null
        ? []
        : [
            {
              key: "webhooks.public_url",
              value: mono(settings.webhooksPublicUrl),
              effect: "The full public webhook URL, including /webhooks/github.",
            },
          ]),
    ],
  ],
  [
    "Tracing",
    settings.tracing === null
      ? [
          {
            key: "tracing.otlp_url",
            value: unset("Not set"),
            effect: "No span export. A change applies after usine up restarts.",
          },
        ]
      : [
          {
            key: "tracing.otlp_url",
            value: mono(settings.tracing.otlpUrl),
            effect:
              "Collector endpoint that receives every span as OTLP/HTTP protobuf. A change applies after usine up restarts.",
          },
          {
            key: "tracing.service_name",
            value: mono(settings.tracing.serviceName),
            effect: "The service.name resource attribute of every exported span.",
          },
        ],
  ],
];

type SettingsPageProps = {
  readonly configuration: ConfigurationView;
  readonly children?: ReactNode;
};

/** Renders the `settings`, `operator`, and `tracing` keys of `usine.yaml` and the webhooks mode, with defaults applied. */
export const SettingsPage = ({ configuration, children }: SettingsPageProps) => (
  <ConfigurationPage entity={entityKey("settings", "instance")} title="Settings">
    <div className="flex max-w-4xl flex-col gap-8 pt-2">
      {children}
      {groups(configuration.settings).map(([group, settings]) => (
        <section key={group} className="flex flex-col gap-3">
          <h2 className="text-md font-semibold">{group}</h2>
          <dl
            className={
              group === panelGroup
                ? "divide-y overflow-hidden rounded-lg border bg-card"
                : "border-t"
            }
          >
            {settings.map(({ key, value, effect }) => (
              <div
                key={key}
                className={cn(
                  "grid gap-x-6 gap-y-1 py-3 sm:grid-cols-[16rem_minmax(0,1fr)]",
                  group === panelGroup ? "px-3" : "border-b",
                )}
              >
                <dt className="font-mono text-xs leading-5 text-muted-foreground">{key}</dt>
                <dd className="flex flex-col gap-0.5 wrap-anywhere">
                  <span>{value}</span>
                  <span className="text-xs text-muted-foreground">{effect}</span>
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </div>
  </ConfigurationPage>
);
