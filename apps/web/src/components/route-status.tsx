import { type ErrorComponentProps, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { BootScreen } from "~/components/boot-screen";
import { Button } from "~/components/ui/button";
import { useRetryOnReconnect } from "~/hooks/use-retry-on-reconnect";
import { rejectionMessage } from "~/lib/api";
import { changeStream } from "~/lib/stream";
import { loadingPage, pageUnavailable, tryAgain } from "~/lib/strings";

export const RoutePending = () => <BootScreen title="usine" description={loadingPage} inPanel />;

type RouteErrorProps = Readonly<ErrorComponentProps>;

export const RouteError = ({ error }: RouteErrorProps) => {
  const router = useRouter();
  useRetryOnReconnect();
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
 * it opens a stream, and loads the page again when that connects after a failure.
 */
export const Unreachable = ({ error }: RouteErrorProps) => {
  const router = useRouter();
  // oxlint-disable-next-line usine/no-unreasoned-effect -- Wait for the server through its change stream.
  useEffect(() => {
    let lost = false;
    return changeStream.connect({
      state: (state) => {
        if (state === "disconnected") lost = true;
        else if (lost) {
          lost = false;
          void router.invalidate();
        }
      },
      notice: () => {},
    });
  }, [router]);
  return (
    <BootScreen title="Server unreachable" description={rejectionMessage(error)} tone="error">
      <Button variant="outline" onClick={() => void router.invalidate()}>
        Retry
      </Button>
    </BootScreen>
  );
};
