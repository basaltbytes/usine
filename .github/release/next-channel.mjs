/** The version assigned by the Release workflow's snapshot publisher. */
export function nextSnapshot(version) {
  const match = /^\d+\.\d+\.\d+-next\.(\d+)\.g([0-9a-f]{7})\.\d+\.\d+$/u.exec(version);
  if (!match || match[0] !== version) throw new Error(`Invalid Next version: ${version}`);
  return { run: Number(match[1]), commit: match[2] };
}

// A retry of failed jobs can reuse a successful plan from before a newer release.
export function verifyNext(current, { run, version }) {
  if (version !== undefined) {
    if (version !== current)
      throw new Error(`Desktop ${version} does not match @usine/server@next (${current})`);
    return;
  }
  if (!Number.isSafeInteger(run) || run <= 0) throw new Error("Invalid release run number");
  if (current !== undefined && nextSnapshot(current).run > run) {
    throw new Error(`Next release run ${run} was superseded by ${current}`);
  }
}

if (import.meta.main) {
  const response = await fetch("https://registry.npmjs.org/@usine%2fserver/next", {
    signal: AbortSignal.timeout(30_000),
  });
  let current;
  if (response.ok) {
    const pkg = await response.json();
    if (pkg.name !== "@usine/server" || !pkg.version)
      throw new Error("Unexpected registry response for @usine/server@next");
    current = pkg.version;
  } else if (response.status !== 404) {
    throw new Error(`Registry check for @usine/server@next failed with HTTP ${response.status}`);
  }
  const version = process.argv[2];
  const run = Number(process.env.GITHUB_RUN_NUMBER);
  verifyNext(current, { version, run });
  console.log(JSON.stringify({ event: "next_channel_verified", current, run, version }));
}
