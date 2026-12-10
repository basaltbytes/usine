import type { ProviderConnection } from "@usine/core/agent/provider";
import { InfoHint } from "~/components/info-hint";
import { StatusNote } from "~/components/status-note";
import { timestampLabel } from "~/lib/strings";
import { cn } from "~/lib/utils";
import {
  aboutSubscription,
  connected,
  disconnected,
  expires,
  keyKind,
  lastRefresh,
  noRefresh,
  subscriptionKind,
  tokenExpiryUnknown,
  tokenReplacementHelp,
  unknownTime,
} from "./strings";

type InstantProps = {
  readonly value: string | null;
  /** What to say when the provider reports no time. */
  readonly missing: string;
};

const Instant = ({ value, missing }: InstantProps) =>
  value === null ? (
    missing
  ) : (
    <time dateTime={value} className="font-mono whitespace-nowrap tabular-nums">
      {timestampLabel(value)}
    </time>
  );

type ProviderStatusProps = {
  readonly connection: ProviderConnection;
  /** The provider's name, for the info button's accessible name. */
  readonly name: string;
};

/**
 * A provider's status on one line, whatever its credential: that it isn't connected, or a check
 * and the credential's kind. A subscription's expiry and last refresh are behind an info button,
 * so every row of the list keeps one height.
 */
export const ProviderStatus = ({ connection, name }: ProviderStatusProps) => (
  <div className="flex shrink-0 items-center gap-1">
    {/* On a phone, "Not connected" drops its icon to stay on one line beside the Connect button. */}
    <p
      className={cn("flex text-xs", connection.credential === null && "max-sm:[&_svg]:hidden")}
      role="status"
    >
      {connection.credential === null ? (
        <StatusNote tone="pending">{disconnected}</StatusNote>
      ) : (
        <StatusNote tone="success">
          {/* The check says connected; the word is for a reader who can't see it. */}
          <span className="sr-only">{`${connected} · `}</span>
          {connection.credential === "api-key" ? keyKind : subscriptionKind}
        </StatusNote>
      )}
    </p>
    {connection.credential === "subscription" && (
      <InfoHint label={aboutSubscription(name)}>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
          <dt className="text-muted-foreground">{expires}</dt>
          <dd>
            <Instant
              value={connection.expiresAt}
              missing={connection.refreshable === false ? tokenExpiryUnknown : unknownTime}
            />
          </dd>
          <dt className="text-muted-foreground">{lastRefresh}</dt>
          <dd>
            <Instant
              value={connection.lastRefresh}
              missing={connection.refreshable === false ? noRefresh : unknownTime}
            />
          </dd>
        </dl>
        {connection.refreshable === false && <p>{tokenReplacementHelp}</p>}
      </InfoHint>
    )}
  </div>
);
