export async function unpublishedPackages(packages, registry) {
  const pending = [];
  for (const { name, version } of packages) {
    const url = new URL(`${encodeURIComponent(name)}/${encodeURIComponent(version)}`, registry);
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (response.status === 404) {
      pending.push(`${name}@${version}`);
      continue;
    }
    if (!response.ok) {
      throw new Error(`Registry check failed for ${name}@${version}: HTTP ${response.status}`);
    }
    const manifest = await response.json();
    if (manifest?.name !== name || manifest?.version !== version) {
      throw new Error(`Registry returned unexpected metadata for ${name}@${version}`);
    }
  }
  return pending;
}

// Returns the names that the registry doesn't know at all. Trusted publishing can't create a
// package, so each of these needs a first publication by hand before the release workflow can
// publish it.
export async function unknownPackages(names, registry) {
  const unknown = [];
  for (const name of names) {
    const url = new URL(encodeURIComponent(name), registry);
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    await response.body?.cancel();
    if (response.status === 404) {
      unknown.push(name);
      continue;
    }
    if (response.status !== 200) {
      throw new Error(`Registry check failed for ${name}: HTTP ${response.status}`);
    }
  }
  return unknown;
}
