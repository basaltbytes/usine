import { type ReactNode, useSyncExternalStore } from "react";
import { BootScreen } from "~/components/boot-screen";
import { Button } from "~/components/ui/button";
import { reloadLabel, versionMismatchCopy, versionMismatchTitle } from "~/lib/strings";
import { type VersionHandshake, versionHandshake } from "~/lib/version";

/** Where the web UI runs: a browser tab, or the desktop app that embeds it. */
type WebApp = "browser" | "desktop";

type VersionMismatchProps = {
  readonly server: string;
  readonly client: string;
  readonly app: WebApp;
  /** Loads the page again, which loads the UI that the instance serves now. */
  readonly reload: () => void;
};

/**
 * The screen of a web UI whose release isn't the instance's: it names both, and offers a reload in
 * a browser tab, or tells the desktop app to install the instance's release.
 */
const VersionMismatch = ({ server, client, app, reload }: VersionMismatchProps) => (
  <BootScreen
    title={versionMismatchTitle}
    description={versionMismatchCopy(server, client, app)}
    tone="error"
  >
    {app === "browser" ? (
      <Button variant="outline" onClick={reload}>
        {reloadLabel}
      </Button>
    ) : undefined}
  </BootScreen>
);

type VersionGateProps = {
  readonly children: ReactNode;
  readonly handshake?: VersionHandshake;
  readonly app?: WebApp;
  readonly reload?: () => void;
};

/**
 * Renders `children` once the instance's versions match this UI's; until then, a loading screen.
 * When they don't match, or a request is refused for its version, it renders the version-mismatch
 * screen instead of `children`, so the page sends the instance no other request.
 */
export const VersionGate = ({
  children,
  handshake = versionHandshake,
  app = "browser",
  reload = () => window.location.reload(),
}: VersionGateProps) => {
  const state = useSyncExternalStore(handshake.subscribe, handshake.current);
  if (state._tag === "Checking") return <BootScreen title="usine" description="Loading…" />;
  if (state._tag === "Mismatched")
    return (
      <VersionMismatch server={state.server} client={state.client} app={app} reload={reload} />
    );
  return children;
};
