/** The oldest Node.js release that usine runs on, as `<major>.<minor>`. */
export const MINIMUM_NODE_VERSION = "22.22";

/**
 * Returns why usine can't run on the Node.js release `version`, such as `22.12.0`, or `undefined`
 * if it can. The module imports nothing, so an entry point can call this function before it loads
 * a module that an older release can't load.
 */
export const nodeVersionRefusal = (version: string): string | undefined => {
  const [minimumMajor = 0, minimumMinor = 0] = MINIMUM_NODE_VERSION.split(".").map(Number);
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > minimumMajor || (major === minimumMajor && minor >= minimumMinor)
    ? undefined
    : `usine needs Node.js ${MINIMUM_NODE_VERSION} or later; this is ${version}.`;
};
