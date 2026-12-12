export const DESKTOP_APP_ORIGIN = "usine-desktop://app";
export const DESKTOP_APP_RETURN = "usine-desktop://auth";
export const DESKTOP_APP_SETUP_RETURN = "usine-desktop://setup";

/** A local folder selected in the system dialog or an API origin entered by the user. */
export type Connection =
  | { readonly kind: "local"; readonly folder: string; readonly apiUrl: string }
  | { readonly kind: "remote"; readonly apiUrl: string };

export type DesktopState =
  | { readonly _tag: "SignedOut"; readonly message?: string }
  | { readonly _tag: "Waiting" }
  | { readonly _tag: "Setup" }
  | { readonly _tag: "SignedIn"; readonly name: string; readonly expiresAt: number | null }
  | { readonly _tag: "Mismatch"; readonly server: string; readonly client: string }
  | { readonly _tag: "UpdateApp" | "UpdateInstance" | "Offline"; readonly message: string };

export interface DesktopSnapshot {
  readonly connections: ReadonlyArray<Connection>;
  readonly keychain: boolean;
  readonly current:
    | (Connection & {
        readonly uiUrl: string | null;
        readonly state: DesktopState;
        readonly behind: boolean;
        readonly version: string;
      })
    | null;
}

/** The sandboxed renderer can start a session, but receives only its display fields. */
export interface DesktopBridge {
  readonly snapshot: () => Promise<DesktopSnapshot>;
  readonly openFolder: () => Promise<void>;
  readonly connect: (origin: string) => Promise<void>;
  readonly switchConnection: (index: number) => Promise<void>;
  readonly signIn: () => Promise<void>;
  readonly cancel: () => Promise<void>;
  readonly signOut: () => Promise<void>;
  readonly unauthorized: () => Promise<void>;
  readonly renewSession: () => Promise<void>;
  readonly openExternal: (url: string) => Promise<void>;
  /** Subscribe to a setup return. A failure includes the server's message. */
  readonly onSetupReturn: (listener: (error?: string) => void) => () => void;
}
