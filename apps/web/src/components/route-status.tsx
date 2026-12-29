import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ErrorComponentProps, useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { BootScreen } from "~/components/boot-screen";
import { Button } from "~/components/ui/button";
import { usePageRecovery } from "~/hooks/use-page-recovery";
import { rejectionMessage } from "~/lib/api";
import { connectionQuery } from "~/lib/changes";
import { allowPageRecovery } from "~/lib/page-recovery";
import { changeStream } from "~/lib/stream";
import {
  loadingPage,
  pageUnavailable,
  retryLabel,
  serverUnreachable,
  tryAgain,
} from "~/lib/strings";

export const RoutePending = () => <BootScreen title="usine" description={loadingPage} inPanel />;

type RouteErrorProps = Readonly<ErrorComponentProps>;

export const RouteError = ({ error }: RouteErrorProps) => {
  const router = useRouter();
  usePageRecovery(useQuery(connectionQuery()).data === "connected");
  return (
    <BootScreen title={pageUnavailable} description={rejectionMessage(error)} tone="error" inPanel>
      <Button variant="outline" onClick={() => void router.invalidate()}>
        {tryAgain}
      </Button>
    </BootScreen>
  );
};

/**
 * The screen of a page whose first reads failed. The shell and its change stream aren't there, so
 * it opens a stream to learn when the server is reachable.
 */
export const Unreachable = ({ error }: RouteErrorProps) => {
  const client = useQueryClient();
  const router = useRouter();
  const [connected, setConnected] = useState(false);
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Wait for the server through its change stream.
  useEffect(
    () =>
      changeStream.connect({
        state: (state) => {
          if (state === "disconnected") allowPageRecovery(client);
          setConnected(state === "connected");
        },
        notice: () => {},
      }),
    [client],
  );
  usePageRecovery(connected);
  return (
    <BootScreen title={serverUnreachable} description={rejectionMessage(error)} tone="error">
      <Button variant="outline" onClick={() => void router.invalidate()}>
        {retryLabel}
      </Button>
    </BootScreen>
  );
};
