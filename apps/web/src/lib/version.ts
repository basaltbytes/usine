import type { ApiVersions } from "@usine/api/versions";

/** The usine release that this build of the web UI belongs to, which it sends to the instance. */
export const webRelease = import.meta.env.USINE_RELEASE;

/** Whether this web UI may talk to the instance that serves it. */
type Handshake =
  /** `GET /api/versions` hasn't answered yet. */
  | { readonly _tag: "Checking" }
  /** The instance has this release, or didn't say which it has. */
  | { readonly _tag: "Compatible" }
  /** The instance has another release, so this UI sends it no other request. */
  | { readonly _tag: "Mismatched"; readonly server: string; readonly client: string };

/** The state of a web UI's version check, which a component reads with `useSyncExternalStore`. */
export interface VersionHandshake {
  readonly subscribe: (listener: () => void) => () => void;
  readonly current: () => Handshake;
  /**
   * Reads the instance's versions with `read`, before any other request. Before v1, when the
   * instance's release isn't `client`, the handshake is mismatched. When the read fails, the
   * handshake is compatible, and the version header of each request guards the session.
   */
  readonly check: (read: () => Promise<ApiVersions>) => Promise<void>;
  /** Records that the instance at release `server` refused a request of another version. */
  readonly mismatch: (server: string) => void;
}

/** Returns the version check of a web UI at release `client`. */
export const createVersionHandshake = (client: string = webRelease): VersionHandshake => {
  let state: Handshake = { _tag: "Checking" };
  const listeners = new Set<() => void>();
  const set = (next: Handshake) => {
    // A mismatch is final: only a reload loads the UI that matches the instance.
    if (state._tag === "Mismatched") return;
    state = next;
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    current: () => state,
    check: (read) =>
      read().then(
        (versions) =>
          set(
            versions.major === null && versions.release !== client
              ? { _tag: "Mismatched", server: versions.release, client }
              : { _tag: "Compatible" },
          ),
        () => set({ _tag: "Compatible" }),
      ),
    mismatch: (server) => set({ _tag: "Mismatched", server, client }),
  };
};

/** The version check of this page, which every API request reports a version refusal to. */
export const versionHandshake = createVersionHandshake();
