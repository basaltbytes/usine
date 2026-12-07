import { useShowsView } from "~/hooks/use-web-pages";
import { Link, useMatchRoute } from "@tanstack/react-router";
import { KeyIcon, SignOutIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "~/components/ui/sidebar";
import { ErrorAlert } from "~/components/error-alert";
import { Acknowledged, authRequest } from "~/lib/auth";
import { rejectionMessage } from "~/lib/api";
import { tokensPageLabel, signOutLabel } from "~/lib/strings";

type SessionMenuProps = {
  /** Whether the menu links to the Tokens page; a refused member has no tokens to manage. */
  readonly withTokens?: boolean;
};

export const SessionMenu = ({ withTokens = true }: SessionMenuProps) => {
  const tokens = useShowsView("tokens") && withTokens;
  const matchRoute = useMatchRoute();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const signOut = async () => {
    setPending(true);
    try {
      await authRequest("/api/auth/sign-out", Acknowledged, { method: "POST" });
      window.location.replace("/sign-in");
    } catch (cause) {
      setError(rejectionMessage(cause));
      setPending(false);
    }
  };
  return (
    <>
      {error !== undefined && <ErrorAlert message={error} />}
      <SidebarMenu>
        {tokens && (
          <SidebarMenuItem>
            <SidebarMenuButton
              isActive={matchRoute({ to: "/tokens" }) !== false}
              render={<Link to="/tokens" />}
            >
              <KeyIcon aria-hidden="true" />
              {tokensPageLabel}
            </SidebarMenuButton>
          </SidebarMenuItem>
        )}
        <SidebarMenuItem>
          <SidebarMenuButton disabled={pending} onClick={() => void signOut()}>
            <SignOutIcon aria-hidden="true" />
            {signOutLabel}
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    </>
  );
};
