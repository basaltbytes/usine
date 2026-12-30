import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse as parsePath } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";
import { generateManifest } from "../../.github/release/generate-manifest.mjs";
import {
  assertSafeNodeOutputDir,
  loadNodeManifest,
  stageNodeRuntime,
} from "../../apps/rune/scripts/stage-node.mjs";
import {
  assertSafeServerOutputDir,
  detectNativeBinaryKind,
  installPackedServer,
  pruneStagedServer,
  resolveStagedClosureVersions,
  verifyStagedServer,
  verifyStagedVersions,
  withStagedManifestVersions,
} from "../../apps/rune/scripts/stage-server.mjs";
import { startLockfileRegistry } from "../lockfile-registry/registry.mjs";

const rootDir = fileURLToPath(new URL("../../", import.meta.url));
const releaseDir = join(rootDir, ".github", "release");
const writeChecksumsScript = join(releaseDir, "write-checksums.sh");
const verifyArtifactsScript = join(releaseDir, "verify-artifacts.sh");
const planDesktopScript = join(releaseDir, "plan-desktop.sh");
const signMacosScript = join(releaseDir, "sign-macos.sh");
const buildMacosDmgScript = join(releaseDir, "build-macos-dmg.sh");
const writeDmgDsStoreScript = join(releaseDir, "write-dmg-dsstore.py");
const dmgBackgroundTiff = join(releaseDir, "dmg-background.tiff");
const renderHomebrewCaskScript = join(
  rootDir,
  "apps",
  "rune",
  "scripts",
  "render-homebrew-cask.sh",
);
const pushHomebrewScript = join(releaseDir, "push-homebrew.sh");
const packageLinuxScript = join(rootDir, "apps", "rune", "scripts", "package-linux.sh");
const installLinuxScript = join(releaseDir, "install-linux.sh");
const renderInstallLinuxScript = join(releaseDir, "render-install-linux.sh");
const verifyLinuxArtifactsScript = join(releaseDir, "verify-linux-artifacts.sh");
const publishGithubReleaseScript = join(releaseDir, "publish-github-release.sh");
const buildLinuxReleaseScript = join(rootDir, "apps", "rune", "scripts", "build-linux-release.sh");
const signLinuxScript = join(releaseDir, "sign-linux.sh");
const checkGlibcScript = join(releaseDir, "check-glibc-floor.sh");
const generateManifestScript = join(releaseDir, "generate-manifest.mjs");
const stageNodeScript = join(rootDir, "apps", "rune", "scripts", "stage-node.mjs");
const stageServerScript = join(rootDir, "apps", "rune", "scripts", "stage-server.mjs");

const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");

function makeScratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runScript(script, args = [], env = {}) {
  return spawnSync("bash", [script, ...args], {
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

test("write-checksums.sh and verify-artifacts.sh verify clean artifacts and fail closed on tampering", (t) => {
  const scratch = makeScratch(t, "usine-checksums-test-");
  const artifacts = join(scratch, "artifacts");
  const armDir = join(artifacts, "desktop-signed-macos-arm64");
  const x64Dir = join(artifacts, "desktop-signed-macos-x64");
  mkdirSync(armDir, { recursive: true });
  mkdirSync(x64Dir, { recursive: true });

  writeFileSync(join(armDir, "usine-0.10.0-macos-arm64.zip"), "arm64-zip-payload");
  writeFileSync(join(armDir, "usine-0.10.0-macos-arm64.dmg"), "arm64-dmg-payload");
  writeFileSync(join(x64Dir, "usine-0.10.0-macos-x64.zip"), "x64-zip-payload");

  const armSum = runScript(writeChecksumsScript, [armDir]);
  assert.equal(armSum.status, 0, armSum.stderr);
  const armDigest = armSum.stdout.trim();
  assert.match(armDigest, /^[0-9a-f]{64}$/u);

  const armSumsText = readFileSync(join(armDir, "SHA256SUMS"), "utf8");
  assert.equal(
    armSumsText,
    [
      `${sha256Hex("arm64-dmg-payload")}  usine-0.10.0-macos-arm64.dmg`,
      `${sha256Hex("arm64-zip-payload")}  usine-0.10.0-macos-arm64.zip`,
      "",
    ].join("\n"),
  );
  assert.equal(sha256Hex(armSumsText), armDigest);

  const x64Sum = runScript(writeChecksumsScript, [x64Dir]);
  assert.equal(x64Sum.status, 0, x64Sum.stderr);
  const x64Digest = x64Sum.stdout.trim();
  assert.match(x64Digest, /^[0-9a-f]{64}$/u);

  const digests = `desktop-signed-macos-arm64=${armDigest} desktop-signed-macos-x64=${x64Digest}`;

  // Valid multi-directory verification passes.
  const valid = runScript(verifyArtifactsScript, [artifacts], { USINE_DIGESTS: digests });
  assert.equal(valid.status, 0, valid.stderr);

  // Valid single-directory verification (.) passes.
  const single = runScript(verifyArtifactsScript, [armDir], { USINE_DIGESTS: `.=${armDigest}` });
  assert.equal(single.status, 0, single.stderr);

  // Wrong digest in USINE_DIGESTS fails closed.
  const wrongDigest = runScript(verifyArtifactsScript, [artifacts], {
    USINE_DIGESTS: `desktop-signed-macos-arm64=${"0".repeat(64)} desktop-signed-macos-x64=${x64Digest}`,
  });
  assert.notEqual(wrongDigest.status, 0);
  assert.match(wrongDigest.stderr, /SHA256SUMS digest mismatch/u);

  // Tampered file byte fails closed.
  writeFileSync(join(armDir, "usine-0.10.0-macos-arm64.zip"), "arm64-zip-PAYL0AD");
  const tampered = runScript(verifyArtifactsScript, [artifacts], { USINE_DIGESTS: digests });
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /checksum mismatch/u);
  writeFileSync(join(armDir, "usine-0.10.0-macos-arm64.zip"), "arm64-zip-payload");

  // Extra smuggled file inside an artifact directory fails closed.
  const smuggled = join(armDir, "smuggled.dylib");
  writeFileSync(smuggled, "evil");
  const withExtra = runScript(verifyArtifactsScript, [artifacts], { USINE_DIGESTS: digests });
  assert.notEqual(withExtra.status, 0);
  assert.match(withExtra.stderr, /file inventory mismatch/u);
  rmSync(smuggled);

  // Extra smuggled top-level file/directory fails closed.
  const extraTop = join(artifacts, "unexpected-leg");
  mkdirSync(extraTop);
  const withExtraTop = runScript(verifyArtifactsScript, [artifacts], { USINE_DIGESTS: digests });
  assert.notEqual(withExtraTop.status, 0);
  assert.match(withExtraTop.stderr, /unexpected artifact directories/u);
  rmSync(extraTop, { recursive: true, force: true });

  // Missing listed file fails closed.
  rmSync(join(x64Dir, "usine-0.10.0-macos-x64.zip"));
  const missingFile = runScript(verifyArtifactsScript, [artifacts], { USINE_DIGESTS: digests });
  assert.notEqual(missingFile.status, 0);
  assert.match(missingFile.stderr, /missing listed file/u);
  writeFileSync(join(x64Dir, "usine-0.10.0-macos-x64.zip"), "x64-zip-payload");

  // Symlink inside artifact directory is rejected by write-checksums.sh and verify-artifacts.sh.
  const symDir = join(scratch, "symlink-test");
  mkdirSync(symDir);
  writeFileSync(join(symDir, "real.bin"), "ok");
  symlinkSync(join(symDir, "real.bin"), join(symDir, "link.bin"));
  const symWrite = runScript(writeChecksumsScript, [symDir]);
  assert.notEqual(symWrite.status, 0);
  assert.match(symWrite.stderr, /symlink/u);

  // Path traversal in SHA256SUMS is rejected even if its SHA256SUMS digest matches.
  const traversalDir = join(scratch, "traversal");
  mkdirSync(traversalDir);
  const outsideFile = join(scratch, "outside.txt");
  writeFileSync(outsideFile, "secret");
  const badSums = `${sha256Hex("secret")}  ../outside.txt\n`;
  writeFileSync(join(traversalDir, "SHA256SUMS"), badSums);
  const traversalVerify = runScript(verifyArtifactsScript, [traversalDir], {
    USINE_DIGESTS: `.=${sha256Hex(badSums)}`,
  });
  assert.notEqual(traversalVerify.status, 0);
  assert.match(traversalVerify.stderr, /unsafe relative path/u);
});

test("plan-desktop.sh validates stable, next, and check channels and rejects mismatched versions", (t) => {
  const scratch = makeScratch(t, "usine-plan-test-");
  const commitSha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

  const runPlan = (env) => {
    const outFile = join(scratch, `out-${Math.random().toString(16).slice(2)}`);
    writeFileSync(outFile, "");
    const result = runScript(planDesktopScript, [], {
      GITHUB_SHA: commitSha,
      GITHUB_REPOSITORY: "basaltbytes/usine",
      GITHUB_OUTPUT: outFile,
      ...env,
    });
    const outputs = Object.fromEntries(
      readFileSync(outFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const idx = line.indexOf("=");
          return [line.slice(0, idx), line.slice(idx + 1)];
        }),
    );
    return { result, outputs };
  };

  const stable = runPlan({ CHANNEL: "stable", VERSION: "0.10.0" });
  assert.equal(stable.result.status, 0, stable.result.stderr);
  assert.deepEqual(stable.outputs, {
    version: "0.10.0",
    channel: "stable",
    commit_sha: commitSha,
    release_tag: "desktop-v0.10.0",
    channel_tag: "desktop-stable",
    prerelease: "false",
    notes_url: "https://github.com/basaltbytes/usine/releases/tag/desktop-v0.10.0",
  });

  const next = runPlan({ CHANNEL: "next", VERSION: "0.10.1-next.312.g1a2b3c4.1.1" });
  assert.equal(next.result.status, 0, next.result.stderr);
  assert.deepEqual(next.outputs, {
    version: "0.10.1-next.312.g1a2b3c4.1.1",
    channel: "next",
    commit_sha: commitSha,
    release_tag: "desktop-v0.10.1-next.312.g1a2b3c4.1.1",
    channel_tag: "desktop-next",
    prerelease: "true",
    notes_url:
      "https://github.com/basaltbytes/usine/releases/tag/desktop-v0.10.1-next.312.g1a2b3c4.1.1",
  });

  const check = runPlan({ CHANNEL: "check", VERSION: "0.10.0-check.42" });
  assert.equal(check.result.status, 0, check.result.stderr);
  assert.deepEqual(check.outputs, {
    version: "0.10.0-check.42",
    channel: "check",
    commit_sha: commitSha,
    release_tag: "desktop-v0.10.0-check.42",
    channel_tag: "",
    prerelease: "true",
    notes_url: "https://github.com/basaltbytes/usine/releases/tag/desktop-v0.10.0-check.42",
  });

  for (const [label, env, expectedError] of [
    ["next version on stable", { CHANNEL: "stable", VERSION: "0.10.1-next.1" }, /prerelease/u],
    ["check version on stable", { CHANNEL: "stable", VERSION: "0.10.0-check.1" }, /prerelease/u],
    ["stable version on next", { CHANNEL: "next", VERSION: "0.10.0" }, /-next\./u],
    ["invalid channel", { CHANNEL: "beta", VERSION: "0.10.0" }, /CHANNEL/u],
    ["unsafe version chars", { CHANNEL: "stable", VERSION: "0.10.0;rm -rf /" }, /valid safe/u],
    [
      "short commit sha",
      { CHANNEL: "stable", VERSION: "0.10.0", GITHUB_SHA: "abc1234" },
      /40-char/u,
    ],
  ]) {
    const failed = runPlan(env);
    assert.notEqual(failed.result.status, 0, label);
    assert.match(failed.result.stderr, expectedError, label);
  }
});

test("generate-manifest.mjs produces valid schema-1 manifests and rejects unexpected files", (t) => {
  const scratch = makeScratch(t, "usine-manifest-test-");
  const signedDir = join(scratch, "signed");
  const armDir = join(signedDir, "desktop-signed-macos-arm64");
  const x64Dir = join(signedDir, "desktop-signed-macos-x64");
  mkdirSync(armDir, { recursive: true });
  mkdirSync(x64Dir, { recursive: true });

  const armZipBytes = Buffer.from("signed-arm64-zip");
  const armDmgBytes = Buffer.from("signed-arm64-dmg-bytes");
  const x64ZipBytes = Buffer.from("signed-x64-zip");
  const x64DmgBytes = Buffer.from("signed-x64-dmg-bytes");

  writeFileSync(join(armDir, "usine-0.10.0-macos-arm64.zip"), armZipBytes);
  writeFileSync(join(armDir, "usine-0.10.0-macos-arm64.dmg"), armDmgBytes);
  writeFileSync(join(armDir, "SHA256SUMS"), "ignored-by-manifest\n");
  writeFileSync(join(x64Dir, "usine-0.10.0-macos-x64.zip"), x64ZipBytes);
  writeFileSync(join(x64Dir, "usine-0.10.0-macos-x64.dmg"), x64DmgBytes);
  writeFileSync(join(x64Dir, "SHA256SUMS"), "ignored-by-manifest\n");

  const outFile = join(scratch, "out", "stable.json");
  execFileSync(
    process.execPath,
    [
      generateManifestScript,
      "--channel",
      "stable",
      "--version",
      "0.10.0",
      "--repo",
      "basaltbytes/usine",
      "--tag",
      "desktop-v0.10.0",
      "--artifacts-dir",
      signedDir,
      "--out",
      outFile,
      "--published-at",
      "2026-12-13T12:00:00Z",
      "--brew-published",
    ],
    { encoding: "utf8" },
  );

  const manifest = JSON.parse(readFileSync(outFile, "utf8"));
  assert.deepEqual(manifest, {
    schema: 1,
    app: "usine",
    artifact: "desktop",
    channel: "stable",
    release: {
      version: "0.10.0",
      published_at: "2026-12-13T12:00:00Z",
      notes_url: "https://github.com/basaltbytes/usine/releases/tag/desktop-v0.10.0",
      rollout_percent: 100,
      required: false,
      targets: {
        "macos-arm64": {
          url: "https://github.com/basaltbytes/usine/releases/download/desktop-v0.10.0/usine-0.10.0-macos-arm64.zip",
          size: armZipBytes.length,
          sha256: sha256Hex(armZipBytes),
        },
        "macos-arm64-dmg": {
          url: "https://github.com/basaltbytes/usine/releases/download/desktop-v0.10.0/usine-0.10.0-macos-arm64.dmg",
          size: armDmgBytes.length,
          sha256: sha256Hex(armDmgBytes),
        },
        "macos-x64": {
          url: "https://github.com/basaltbytes/usine/releases/download/desktop-v0.10.0/usine-0.10.0-macos-x64.zip",
          size: x64ZipBytes.length,
          sha256: sha256Hex(x64ZipBytes),
        },
        "macos-x64-dmg": {
          url: "https://github.com/basaltbytes/usine/releases/download/desktop-v0.10.0/usine-0.10.0-macos-x64.dmg",
          size: x64DmgBytes.length,
          sha256: sha256Hex(x64DmgBytes),
        },
      },
      distributions: [
        { kind: "direct" },
        {
          kind: "brew",
          cask: "basaltbytes/tap/usine",
          version: "0.10.0",
          command: "brew upgrade --cask basaltbytes/tap/usine",
        },
      ],
    },
  });

  // The same channel can ship with or without signed Windows downloads.
  const multiDir = join(scratch, "multi-next");
  mkdirSync(multiDir);
  const nextVersion = "0.10.1-next.99.gabcdef1.1.1";
  const allTargets = [
    ["macos-arm64", ".zip"],
    ["linux-x64", ".tar.gz"],
    ["linux-x64-sig", ".tar.gz.sig"],
    ["linux-x64-deb", ".deb"],
    ["linux-x64-rpm", ".rpm"],
    ["linux-arm64", ".tar.gz"],
    ["linux-arm64-sig", ".tar.gz.sig"],
    ["linux-arm64-deb", ".deb"],
    ["linux-arm64-rpm", ".rpm"],
    ["windows-x64", ".zip"],
    ["windows-x64-setup", "-setup.exe"],
    ["windows-arm64", ".zip"],
    ["windows-arm64-setup", "-setup.exe"],
  ];
  for (const [key, ext] of allTargets) {
    const platform = key.replace(/-(?:sig|deb|rpm|setup)$/u, "");
    writeFileSync(join(multiDir, `usine-${nextVersion}-${platform}${ext}`), `payload-${key}`);
  }
  const nextOptions = {
    channel: "next",
    version: nextVersion,
    apiContract: "455bdcdcb7df3ca8",
    tag: `desktop-v${nextVersion}`,
    artifactsDir: multiDir,
    publishedAt: "2026-12-13T12:30:00Z",
  };
  const nextManifest = generateManifest(nextOptions);
  assert.deepEqual(
    Object.keys(nextManifest.release.targets),
    allTargets.map(([key]) => key).sort(),
  );
  assert.deepEqual(nextManifest.release.distributions, [{ kind: "direct" }]);
  assert.equal(nextManifest.release.api_contract, "455bdcdcb7df3ca8");

  for (const arch of ["x64", "arm64"]) {
    const base = `usine-${nextVersion}-windows-${arch}`;
    rmSync(join(multiDir, `${base}.zip`));
    rmSync(join(multiDir, `${base}-setup.exe`));
  }
  assert.deepEqual(
    Object.keys(generateManifest(nextOptions).release.targets),
    Object.keys(nextManifest.release.targets).filter((key) => !key.startsWith("windows-")),
  );

  // Fails closed on --brew-published for next, empty dirs, or unrecognized files.
  assert.throws(
    () =>
      generateManifest({
        channel: "next",
        version: nextVersion,
        tag: `desktop-v${nextVersion}`,
        artifactsDir: multiDir,
        brewPublished: true,
      }),
    /--brew-published is only valid on the stable channel/u,
  );

  const emptyDir = join(scratch, "empty");
  mkdirSync(emptyDir);
  assert.throws(
    () =>
      generateManifest({
        channel: "stable",
        version: "0.10.0",
        tag: "desktop-v0.10.0",
        artifactsDir: emptyDir,
      }),
    /No release artifacts found/u,
  );

  writeFileSync(join(armDir, "unexpected.txt"), "stray");
  assert.throws(
    () =>
      generateManifest({
        channel: "stable",
        version: "0.10.0",
        tag: "desktop-v0.10.0",
        artifactsDir: signedDir,
      }),
    /Unrecognized artifact filename/u,
  );
});

test("sign-linux.sh produces verifiable Ed25519 signatures and check-glibc-floor.sh enforces the 2.36 ceiling", (t) => {
  const scratch = makeScratch(t, "usine-linux-release-test-");

  // Ed25519 sign & verify round-trip (sign-linux.sh via OpenSSL verified by node:crypto).
  const privKey = join(scratch, "linux-ed25519.pem");
  const binary = join(scratch, "usine-0.10.0-linux-x64.tar.gz");
  const sigFromFile = join(scratch, "from-file.sig");
  const sigFromHex = join(scratch, "from-hex.sig");
  writeFileSync(binary, "linux-archive-contents");

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(privKey, privateKey.export({ type: "pkcs8", format: "pem" }));

  const sign1 = runScript(signLinuxScript, [binary, privKey, sigFromFile]);
  assert.equal(sign1.status, 0, sign1.stderr);
  const sigBytes = readFileSync(sigFromFile);
  assert.equal(sigBytes.length, 64);

  const expectedDigest = sha256Hex("linux-archive-contents");
  const sign2 = runScript(signLinuxScript, [expectedDigest, privKey, sigFromHex]);
  assert.equal(sign2.status, 0, sign2.stderr);
  assert.deepEqual(sigBytes, readFileSync(sigFromHex));

  assert.equal(
    verify(
      null,
      Buffer.from(`dev.usine.desktop.linux-artifact.v1\n${expectedDigest}\n`, "utf8"),
      publicKey,
      sigBytes,
    ),
    true,
  );

  // Verify tampered digest fails Ed25519 verification.
  assert.equal(
    verify(
      null,
      Buffer.from(`dev.usine.desktop.linux-artifact.v1\n${"0".repeat(64)}\n`, "utf8"),
      publicKey,
      sigBytes,
    ),
    false,
  );

  // check-glibc-floor.sh tests with stub objdump on PATH.
  const stubBin = join(scratch, "bin");
  mkdirSync(stubBin);
  const fakeBinary = join(scratch, "usine-rune");
  writeFileSync(fakeBinary, "elf");
  writeFileSync(join(stubBin, "objdump"), '#!/bin/sh\nprintf "%s\\n" "$STUB_OBJDUMP_OUTPUT"\n', {
    mode: 0o755,
  });

  const okFloor = runScript(checkGlibcScript, [fakeBinary, "2.36"], {
    PATH: `${stubBin}:${process.env.PATH}`,
    STUB_OBJDUMP_OUTPUT: "00000000 DF *UND* GLIBC_2.9 foo\n00000000 DF *UND* GLIBC_2.36 bar",
  });
  assert.equal(okFloor.status, 0, okFloor.stderr);
  assert.match(okFloor.stdout, /max GLIBC version is 2\.36/u);

  const badFloor = runScript(checkGlibcScript, [fakeBinary, "2.36"], {
    PATH: `${stubBin}:${process.env.PATH}`,
    STUB_OBJDUMP_OUTPUT:
      "00000000 DF *UND* GLIBC_2.17 foo\n00000000 DF *UND* GLIBC_2.38 __isoc23_strtol",
  });
  assert.notEqual(badFloor.status, 0);
  assert.match(badFloor.stderr, /GLIBC_2\.38/u);
});

test("sign-macos.sh and build-macos-dmg.sh build styled APFS ULFO disk images and preserve resource forks", (t) => {
  const signScript = readFileSync(signMacosScript, "utf8");
  assert.match(signScript, /build-macos-dmg\.sh/u);
  assert.match(signScript, /Node\.entitlements/u);
  assert.match(signScript, /Contents\/Resources\/node\/bin\/node/u);
  assert.match(signScript, /dev\.usine\.desktop\.node/u);
  assert.doesNotMatch(signScript, /-format UDZO/u);
  const dittoZipCalls = signScript.match(/\/usr\/bin\/ditto -c -k[^\n]*/gu) ?? [];
  assert.equal(dittoZipCalls.length, 2);
  for (const call of dittoZipCalls) {
    assert.match(call, /--sequesterRsrc/u);
    assert.match(call, /--keepParent/u);
  }

  const dmgScript = readFileSync(buildMacosDmgScript, "utf8");
  assert.match(dmgScript, /hdiutil create[\s\S]*-fs APFS[\s\S]*-type UDIF/u);
  assert.match(dmgScript, /hdiutil convert[\s\S]*-format ULFO/u);
  assert.doesNotMatch(dmgScript, /-format UDZO/u);
  assert.match(dmgScript, /dmg-background\.tiff/u);
  assert.match(dmgScript, /\.VolumeIcon\.icns/u);
  assert.match(dmgScript, /write-dmg-dsstore\.py/u);
  assert.ok(existsSync(dmgBackgroundTiff), "dmg-background.tiff must exist in .github/release");
  assert.ok(readFileSync(dmgBackgroundTiff).length > 1000);

  // Verify write-dmg-dsstore.py emits a valid Bud1 .DS_Store with bwsp, icvp, pBBk, and Iloc records.
  const scratch = makeScratch(t, "usine-dsstore-test-");
  mkdirSync(join(scratch, ".background"), { recursive: true });
  writeFileSync(join(scratch, ".background", "background.tiff"), "fake-tiff-bytes");
  const fakeBookmark = join(scratch, "bg.bookmark");
  writeFileSync(fakeBookmark, "bookFAKEBOOKMARKPAYLOAD");

  const dsRun = spawnSync(
    "python3",
    [writeDmgDsStoreScript, scratch, "Usine", ".background/background.tiff", fakeBookmark],
    { encoding: "utf8" },
  );
  assert.equal(dsRun.status, 0, dsRun.stderr);

  const dsBytes = readFileSync(join(scratch, ".DS_Store"));
  assert.equal(dsBytes.subarray(4, 8).toString("ascii"), "Bud1");
  assert.ok(dsBytes.includes(Buffer.from("bwsp", "ascii")));
  assert.ok(dsBytes.includes(Buffer.from("icvp", "ascii")));
  assert.ok(dsBytes.includes(Buffer.from("pBBk", "ascii")));
  assert.ok(dsBytes.includes(Buffer.from("Iloc", "ascii")));
  assert.ok(dsBytes.includes(Buffer.from("bookFAKEBOOKMARKPAYLOAD", "ascii")));
});

test("Usine.entitlements stays minimal, non-sandboxed, and mirrors packaging/macos/Usine.entitlements", () => {
  const releaseEntitlements = readFileSync(join(releaseDir, "Usine.entitlements"), "utf8");
  assert.match(releaseEntitlements, /<dict\/>/u);
  assert.doesNotMatch(releaseEntitlements, /<key>com\.apple\.security\.app-sandbox<\/key>/u);
  assert.doesNotMatch(releaseEntitlements, /<key>com\.apple\.security\.get-task-allow<\/key>/u);

  const packagingEntitlementsPath = join(
    rootDir,
    "apps",
    "rune",
    "packaging",
    "macos",
    "Usine.entitlements",
  );
  if (existsSync(packagingEntitlementsPath)) {
    assert.equal(releaseEntitlements, readFileSync(packagingEntitlementsPath, "utf8"));
  }

  const releaseNodeEntitlements = readFileSync(join(releaseDir, "Node.entitlements"), "utf8");
  assert.match(releaseNodeEntitlements, /<key>com\.apple\.security\.cs\.allow-jit<\/key>/u);
  assert.match(
    releaseNodeEntitlements,
    /<key>com\.apple\.security\.cs\.allow-unsigned-executable-memory<\/key>/u,
  );
  assert.match(
    releaseNodeEntitlements,
    /<key>com\.apple\.security\.cs\.disable-library-validation<\/key>/u,
  );
  assert.doesNotMatch(releaseNodeEntitlements, /<key>com\.apple\.security\.get-task-allow<\/key>/u);
  assert.doesNotMatch(releaseNodeEntitlements, /<key>com\.apple\.security\.app-sandbox<\/key>/u);

  const packagingNodeEntitlementsPath = join(
    rootDir,
    "apps",
    "rune",
    "packaging",
    "macos",
    "Node.entitlements",
  );
  assert.equal(releaseNodeEntitlements, readFileSync(packagingNodeEntitlementsPath, "utf8"));
});

test("node-runtime.json, stage-node.mjs, and stage-server.mjs enforce pinned SHA-256 and zero native/symlink payloads", async (t) => {
  const manifest = loadNodeManifest();
  assert.match(manifest.version, /^24\.\d+\.\d+$/u);
  for (const target of [
    "macos-arm64",
    "macos-x64",
    "linux-x64",
    "linux-arm64",
    "windows-x64",
    "windows-arm64",
  ]) {
    assert.ok(manifest.targets[target], `missing node-runtime target ${target}`);
    assert.match(manifest.targets[target].sha256, /^[0-9a-f]{64}$/u);
  }

  // Test stageNodeRuntime offline with a synthetic archive and manifest.
  const scratch = makeScratch(t, "usine-stage-node-test-");
  const fakeRoot = join(scratch, "node-v24.99.0-darwin-arm64");
  mkdirSync(join(fakeRoot, "bin"), { recursive: true });
  mkdirSync(join(fakeRoot, "include"), { recursive: true });
  writeFileSync(join(fakeRoot, "bin", "node"), "#!/bin/sh\necho node\n");
  symlinkSync("../lib/npm", join(fakeRoot, "bin", "npm"));
  writeFileSync(join(fakeRoot, "include", "node.h"), "// header\n");
  writeFileSync(join(fakeRoot, "LICENSE"), "MIT\n");

  const archivePath = join(scratch, "node-v24.99.0-darwin-arm64.tar.gz");
  assert.equal(
    spawnSync("tar", ["-czf", archivePath, "-C", scratch, "node-v24.99.0-darwin-arm64"]).status,
    0,
  );
  const archiveSha = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
  const customManifest = join(scratch, "node-runtime.json");
  writeFileSync(
    customManifest,
    JSON.stringify({
      version: "24.99.0",
      targets: {
        "macos-arm64": { filename: "node-v24.99.0-darwin-arm64.tar.gz", sha256: archiveSha },
      },
    }),
  );

  const outNode = join(scratch, "staged-node");
  const staged = await stageNodeRuntime({
    target: "macos-arm64",
    outDir: outNode,
    archivePath,
    manifestPath: customManifest,
  });
  assert.equal(staged.version, "24.99.0");
  assert.ok(existsSync(join(outNode, "bin", "node")));
  assert.ok(existsSync(join(outNode, "LICENSE")));
  assert.deepEqual(JSON.parse(readFileSync(join(outNode, ".usine-node-stage.json"), "utf8")), {
    stagedBy: "apps/rune/scripts/stage-node.mjs",
    version: "24.99.0",
    target: "macos-arm64",
  });
  assert.ok(!existsSync(join(outNode, "bin", "npm")), "npm symlink must not be copied");
  assert.ok(!existsSync(join(outNode, "include")), "headers must not be copied");

  // Reject SHA-256 mismatch.
  writeFileSync(
    customManifest,
    JSON.stringify({
      version: "24.99.0",
      targets: {
        "macos-arm64": { filename: "node-v24.99.0-darwin-arm64.tar.gz", sha256: "0".repeat(64) },
      },
    }),
  );
  await assert.rejects(
    stageNodeRuntime({
      target: "macos-arm64",
      outDir: outNode,
      archivePath,
      manifestPath: customManifest,
    }),
    /SHA-256 mismatch/u,
  );

  // Test pruneStagedServer & verifyStagedServer against native binaries, symlinks, and WASM .so files.
  const serverDir = join(scratch, "staged-server");
  mkdirSync(join(serverDir, "node_modules", "@usine", "server", "dist"), { recursive: true });
  mkdirSync(join(serverDir, "node_modules", "@usine", "web", "dist"), { recursive: true });
  mkdirSync(join(serverDir, "node_modules", "@usine", "api", "dist"), { recursive: true });
  mkdirSync(join(serverDir, "node_modules", "@usine", "engine", "drizzle"), { recursive: true });
  mkdirSync(join(serverDir, "node_modules", "@anthropic-ai", "claude-agent-sdk-darwin-arm64"), {
    recursive: true,
  });
  mkdirSync(join(serverDir, "node_modules", "@earendil-works", "pi-tui", "native"), {
    recursive: true,
  });
  mkdirSync(join(serverDir, "node_modules", "quickjs-wasi", "extensions", "crypto"), {
    recursive: true,
  });
  mkdirSync(join(serverDir, "node_modules", ".bin"), { recursive: true });

  writeFileSync(join(serverDir, "node_modules", "@usine", "server", "dist", "main.js"), "// main");
  writeFileSync(join(serverDir, "node_modules", "@usine", "server", "dist", "main.js.map"), "{}");
  writeFileSync(
    join(serverDir, "node_modules", "@usine", "server", "package.json"),
    JSON.stringify({ name: "@usine/server", version: "0.10.0" }),
  );
  writeFileSync(join(serverDir, "node_modules", "@usine", "web", "dist", "index.html"), "<html/>");
  writeFileSync(
    join(serverDir, "node_modules", "@usine", "api", "dist", "contract.txt"),
    "0".repeat(16),
  );
  mkdirSync(join(serverDir, "node_modules", "@usine", "engine", "drizzle", "meta"), {
    recursive: true,
  });
  writeFileSync(
    join(serverDir, "node_modules", "@usine", "engine", "drizzle", "meta", "_journal.json"),
    "{}",
  );
  // Simulated 366 MB claude binary & pi-tui .node binary (Mach-O magic bytes) that must be stripped.
  writeFileSync(
    join(serverDir, "node_modules", "@anthropic-ai", "claude-agent-sdk-darwin-arm64", "claude"),
    Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]),
  );
  writeFileSync(
    join(serverDir, "node_modules", "@earendil-works", "pi-tui", "native", "darwin.node"),
    Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]),
  );
  // WASM module disguised with .so extension (quickjs-wasi) must be kept and allowed.
  const wasmSo = join(
    serverDir,
    "node_modules",
    "quickjs-wasi",
    "extensions",
    "crypto",
    "crypto.so",
  );
  writeFileSync(wasmSo, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
  symlinkSync("../@usine/server/dist/main.js", join(serverDir, "node_modules", ".bin", "usine"));

  assert.equal(detectNativeBinaryKind(wasmSo), null);
  pruneStagedServer(serverDir);
  assert.ok(
    !existsSync(join(serverDir, "node_modules", "@anthropic-ai", "claude-agent-sdk-darwin-arm64")),
  );
  assert.ok(!existsSync(join(serverDir, "node_modules", "@earendil-works", "pi-tui", "native")));
  assert.ok(!existsSync(join(serverDir, "node_modules", ".bin")));
  assert.ok(
    !existsSync(join(serverDir, "node_modules", "@usine", "server", "dist", "main.js.map")),
  );
  assert.ok(existsSync(wasmSo), "WASM .so files must remain intact");
  assert.ok(verifyStagedServer(serverDir).fileCount >= 5);

  // An unexpected stray ELF binary must fail verification.
  const strayElf = join(serverDir, "node_modules", "stray.node");
  writeFileSync(strayElf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
  assert.equal(detectNativeBinaryKind(strayElf), "ELF");
  assert.throws(() => verifyStagedServer(serverDir), /unexpected native binaries/u);
});

test("stage-node.mjs protects unrelated files and rejects unsafe output directories", async (t) => {
  assert.throws(() => assertSafeNodeOutputDir(rootDir), /missing ownership marker/u);
  assert.throws(() => assertSafeNodeOutputDir(parsePath(rootDir).root), /filesystem root/u);

  const scratch = makeScratch(t, "usine-stage-node-safe-");
  const fakeRoot = join(scratch, "node-v24.99.0-darwin-arm64");
  mkdirSync(join(fakeRoot, "bin"), { recursive: true });
  writeFileSync(join(fakeRoot, "bin", "node"), "#!/bin/sh\necho node\n");
  writeFileSync(join(fakeRoot, "LICENSE"), "MIT\n");

  const archivePath = join(scratch, "node-v24.99.0-darwin-arm64.tar.gz");
  assert.equal(
    spawnSync("tar", ["-czf", archivePath, "-C", scratch, "node-v24.99.0-darwin-arm64"]).status,
    0,
  );
  const archiveSha = sha256Hex(readFileSync(archivePath));
  const customManifest = join(scratch, "node-runtime.json");
  writeFileSync(
    customManifest,
    JSON.stringify({
      version: "24.99.0",
      targets: {
        "macos-arm64": { filename: "node-v24.99.0-darwin-arm64.tar.gz", sha256: archiveSha },
      },
    }),
  );

  // Reject a pre-existing directory with an unrelated file via both API and CLI without deleting it.
  const unrelatedDir = join(scratch, "unrelated");
  mkdirSync(unrelatedDir, { recursive: true });
  const keepFile = join(unrelatedDir, "keep.txt");
  writeFileSync(keepFile, "do-not-delete\n");

  await assert.rejects(
    stageNodeRuntime({
      target: "macos-arm64",
      outDir: unrelatedDir,
      archivePath,
      manifestPath: customManifest,
    }),
    /missing ownership marker/u,
  );
  assert.equal(readFileSync(keepFile, "utf8"), "do-not-delete\n");

  const cliUnrelated = spawnSync(
    process.execPath,
    [
      stageNodeScript,
      "--target",
      "macos-arm64",
      "--out-dir",
      unrelatedDir,
      "--archive",
      archivePath,
      "--manifest",
      customManifest,
    ],
    { encoding: "utf8" },
  );
  assert.notEqual(cliUnrelated.status, 0);
  assert.match(cliUnrelated.stderr, /missing ownership marker/u);
  assert.equal(readFileSync(keepFile, "utf8"), "do-not-delete\n");

  // Stage into a fresh directory, then verify re-staging into the same directory succeeds.
  const outNode = join(scratch, "staged-node");
  await stageNodeRuntime({
    target: "macos-arm64",
    outDir: outNode,
    archivePath,
    manifestPath: customManifest,
  });
  await stageNodeRuntime({
    target: "macos-arm64",
    outDir: outNode,
    archivePath,
    manifestPath: customManifest,
  });
  assert.ok(existsSync(join(outNode, "bin", "node")));
  assert.ok(existsSync(join(outNode, ".usine-node-stage.json")));

  // Reject the previously staged directory once an unrelated file is added, preserving the file.
  const addedFile = join(outNode, "extra.txt");
  writeFileSync(addedFile, "keep-me\n");
  await assert.rejects(
    stageNodeRuntime({
      target: "macos-arm64",
      outDir: outNode,
      archivePath,
      manifestPath: customManifest,
    }),
    /unexpected entry 'extra\.txt'/u,
  );
  assert.equal(readFileSync(addedFile, "utf8"), "keep-me\n");
  rmSync(addedFile);

  // Reject unexpected entries inside bin/ as well, preserving them.
  const extraBin = join(outNode, "bin", "other-tool");
  writeFileSync(extraBin, "keep-bin\n");
  await assert.rejects(
    stageNodeRuntime({
      target: "macos-arm64",
      outDir: outNode,
      archivePath,
      manifestPath: customManifest,
    }),
    /unexpected entry 'bin\/other-tool'/u,
  );
  assert.equal(readFileSync(extraBin, "utf8"), "keep-bin\n");

  // Reject a symlink output path without modifying its target.
  const symlinkOut = join(scratch, "node-link");
  symlinkSync(unrelatedDir, symlinkOut);
  assert.throws(() => assertSafeNodeOutputDir(symlinkOut), /non-directory or symlink/u);
  assert.equal(readFileSync(keepFile, "utf8"), "do-not-delete\n");
});

test("stage-server.mjs protects unrelated files and rejects unsafe output directories", (t) => {
  assert.throws(() => assertSafeServerOutputDir(rootDir), /non-owned directory/u);
  assert.throws(() => assertSafeServerOutputDir(parsePath(rootDir).root), /filesystem root/u);

  const scratch = makeScratch(t, "usine-stage-server-safe-");
  const missingDir = join(scratch, "does-not-exist");
  assert.doesNotThrow(() => assertSafeServerOutputDir(missingDir));

  const emptyDir = join(scratch, "empty");
  mkdirSync(emptyDir, { recursive: true });
  assert.doesNotThrow(() => assertSafeServerOutputDir(emptyDir));

  // Reject a pre-existing directory with an unrelated file via both helper and CLI.
  const unrelatedDir = join(scratch, "unrelated");
  mkdirSync(unrelatedDir, { recursive: true });
  const keepFile = join(unrelatedDir, "keep.txt");
  writeFileSync(keepFile, "precious-data\n");

  assert.throws(() => assertSafeServerOutputDir(unrelatedDir), /missing package\.json/u);
  assert.equal(readFileSync(keepFile, "utf8"), "precious-data\n");

  const cliUnrelated = spawnSync(process.execPath, [stageServerScript, "--out-dir", unrelatedDir], {
    encoding: "utf8",
  });
  assert.notEqual(cliUnrelated.status, 0);
  assert.match(cliUnrelated.stderr, /missing package\.json/u);
  assert.equal(readFileSync(keepFile, "utf8"), "precious-data\n");

  // Accept an owned usine-bundled-server directory, then reject it once an unrelated file appears.
  const ownedDir = join(scratch, "owned-server");
  mkdirSync(join(ownedDir, "node_modules"), { recursive: true });
  writeFileSync(
    join(ownedDir, "package.json"),
    `${JSON.stringify({ name: "usine-bundled-server", private: true, type: "module" }, null, 2)}\n`,
  );
  writeFileSync(join(ownedDir, "package-lock.json"), "{}\n");
  assert.doesNotThrow(() => assertSafeServerOutputDir(ownedDir));

  const addedFile = join(ownedDir, "notes.txt");
  writeFileSync(addedFile, "stay-intact\n");
  assert.throws(() => assertSafeServerOutputDir(ownedDir), /unexpected entry 'notes\.txt'/u);
  assert.equal(readFileSync(addedFile, "utf8"), "stay-intact\n");

  const cliContaminated = spawnSync(process.execPath, [stageServerScript, "--out-dir", ownedDir], {
    encoding: "utf8",
  });
  assert.notEqual(cliContaminated.status, 0);
  assert.match(cliContaminated.stderr, /unexpected entry 'notes\.txt'/u);
  assert.equal(readFileSync(addedFile, "utf8"), "stay-intact\n");

  // Reject a symlink output path without modifying its target.
  const symlinkOut = join(scratch, "server-link");
  symlinkSync(unrelatedDir, symlinkOut);
  assert.throws(() => assertSafeServerOutputDir(symlinkOut), /non-directory or symlink/u);
  assert.equal(readFileSync(keepFile, "utf8"), "precious-data\n");
});

test("stage-server.mjs runs no install script of a package that it stages", async (t) => {
  const scratch = makeScratch(t, "usine-stage-server-scripts-");
  const source = join(scratch, "source");
  const stageDir = join(scratch, "stage");
  mkdirSync(source);
  mkdirSync(stageDir);
  writeFileSync(
    join(source, "package.json"),
    JSON.stringify({
      name: "scripted",
      version: "1.0.0",
      scripts: { postinstall: `node -e "fs.writeFileSync('ran', '')"` },
    }),
  );
  execFileSync("npm", ["pack", "--pack-destination", scratch], { cwd: source, stdio: "ignore" });
  writeFileSync(join(stageDir, "package.json"), JSON.stringify({ private: true }));

  // The staging's environment leaves out the developer's npm configuration, where `ignore-scripts`
  // would hide a missing flag.
  const registry = await startLockfileRegistry({ members: [] });
  t.after(registry.close);
  installPackedServer(stageDir, [join(scratch, "scripted-1.0.0.tgz")], registry.environment);

  const installed = join(stageDir, "node_modules", "scripted");
  assert.ok(existsSync(join(installed, "package.json")));
  assert.ok(!existsSync(join(installed, "ran")), "npm ran the postinstall script");
});

test("stage-server.mjs resolves Next and prerelease closure versions, restores manifests, and verifies pins", (t) => {
  const scratch = makeScratch(t, "usine-stage-server-versions-");
  const closure = [
    { name: "@usine/server", version: "0.10.0", path: join(scratch, "server") },
    { name: "@usine/gateway", version: "0.4.2", path: join(scratch, "gateway") },
    { name: "@usine/web", version: "0.10.0", path: join(scratch, "web") },
    { name: "@usine/api", version: "0.3.1", path: join(scratch, "api") },
    { name: "@usine/plugin", version: "0.2.0", path: join(scratch, "plugin") },
  ];

  // Stable (omitted or matching workspace version) keeps each package's workspace version.
  const stableDefault = resolveStagedClosureVersions(closure, undefined);
  assert.deepEqual(
    stableDefault.map(({ name, baseVersion, version }) => ({ name, baseVersion, version })),
    closure.map(({ name, version }) => ({ name, baseVersion: version, version })),
  );
  const stableExplicit = resolveStagedClosureVersions(closure, "0.10.0");
  assert.deepEqual(
    stableExplicit.map(({ name, version }) => ({ name, version })),
    closure.map(({ name, version }) => ({ name, version })),
  );

  // Next snapshot bumps every package's patch version with the shared Next prerelease suffix.
  const nextServerVersion = "0.10.1-next.42.gabcdef0.1.1";
  const nextGatewayVersion = "0.4.3-next.42.gabcdef0.1.1";
  const nextResolved = resolveStagedClosureVersions(closure, nextServerVersion);
  assert.deepEqual(
    nextResolved.map(({ name, baseVersion, version }) => ({ name, baseVersion, version })),
    [
      { name: "@usine/server", baseVersion: "0.10.0", version: nextServerVersion },
      { name: "@usine/gateway", baseVersion: "0.4.2", version: nextGatewayVersion },
      { name: "@usine/web", baseVersion: "0.10.0", version: nextServerVersion },
      { name: "@usine/api", baseVersion: "0.3.1", version: "0.3.2-next.42.gabcdef0.1.1" },
      { name: "@usine/plugin", baseVersion: "0.2.0", version: "0.2.1-next.42.gabcdef0.1.1" },
    ],
  );

  // Check and dev prereleases keep each package's core version and append the prerelease suffix.
  const checkResolved = resolveStagedClosureVersions(closure, "0.10.0-check.42");
  assert.deepEqual(
    checkResolved.map(({ name, version }) => ({ name, version })),
    [
      { name: "@usine/server", version: "0.10.0-check.42" },
      { name: "@usine/gateway", version: "0.4.2-check.42" },
      { name: "@usine/web", version: "0.10.0-check.42" },
      { name: "@usine/api", version: "0.3.1-check.42" },
      { name: "@usine/plugin", version: "0.2.0-check.42" },
    ],
  );

  // Reject mismatched or invalid versions and missing @usine/server.
  assert.throws(
    () => resolveStagedClosureVersions(closure, "0.10.0-next.42.gabcdef0.1.1"),
    /Requested Next version/u,
  );
  assert.throws(() => resolveStagedClosureVersions(closure, "0.1.0"), /does not match/u);
  assert.throws(() => resolveStagedClosureVersions(closure, "0.11.0-check.42"), /does not match/u);
  assert.throws(() => resolveStagedClosureVersions(closure, "not-semver"), /valid SemVer/u);
  assert.throws(
    () => resolveStagedClosureVersions(closure.slice(1), nextServerVersion),
    /missing @usine\/server/u,
  );

  // withStagedManifestVersions updates package.json during callback and restores byte-for-byte.
  const originals = new Map();
  for (const member of closure) {
    mkdirSync(member.path, { recursive: true });
    // Deliberately include non-standard formatting so byte-for-byte restoration is tested.
    const raw = Buffer.from(
      `{\n    "name": "${member.name}",\n    "version": "${member.version}"\n}\n`,
      "utf8",
    );
    writeFileSync(join(member.path, "package.json"), raw);
    originals.set(member.name, raw);
  }

  let observedDuringCallback;
  const returned = withStagedManifestVersions(nextResolved, () => {
    observedDuringCallback = Object.fromEntries(
      nextResolved.map((member) => [
        member.name,
        JSON.parse(readFileSync(join(member.path, "package.json"), "utf8")).version,
      ]),
    );
    return "packed-ok";
  });
  assert.equal(returned, "packed-ok");
  assert.deepEqual(observedDuringCallback, {
    "@usine/server": nextServerVersion,
    "@usine/gateway": nextGatewayVersion,
    "@usine/web": nextServerVersion,
    "@usine/api": "0.3.2-next.42.gabcdef0.1.1",
    "@usine/plugin": "0.2.1-next.42.gabcdef0.1.1",
  });
  for (const member of closure) {
    assert.ok(
      readFileSync(join(member.path, "package.json")).equals(originals.get(member.name)),
      `${member.name} package.json must be restored byte-for-byte after success`,
    );
  }

  assert.throws(() => {
    withStagedManifestVersions(nextResolved, () => {
      assert.equal(
        JSON.parse(readFileSync(join(closure[1].path, "package.json"), "utf8")).version,
        nextGatewayVersion,
      );
      throw new Error("simulated pack failure");
    });
  }, /simulated pack failure/u);
  for (const member of closure) {
    assert.ok(
      readFileSync(join(member.path, "package.json")).equals(originals.get(member.name)),
      `${member.name} package.json must be restored byte-for-byte after failure`,
    );
  }

  // verifyStagedVersions accepts synchronized Next snapshot packages, pins, and web build metadata.
  const stageDir = join(scratch, "staged-next");
  for (const member of nextResolved) {
    const pkgDir = join(stageDir, "node_modules", ...member.name.split("/"));
    mkdirSync(pkgDir, { recursive: true });
    const manifest =
      member.name === "@usine/server"
        ? {
            name: member.name,
            version: member.version,
            dependencies: {
              "@usine/gateway": nextGatewayVersion,
              "@usine/web": nextServerVersion,
              "@usine/api": "0.3.2-next.42.gabcdef0.1.1",
              "@usine/plugin": "0.2.1-next.42.gabcdef0.1.1",
            },
          }
        : { name: member.name, version: member.version };
    writeFileSync(join(pkgDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  const webBuildDir = join(stageDir, "node_modules", "@usine", "web", "dist");
  mkdirSync(webBuildDir, { recursive: true });
  writeFileSync(join(webBuildDir, "build.json"), JSON.stringify({ version: nextServerVersion }));

  assert.deepEqual(verifyStagedVersions(stageDir, nextResolved), {
    version: nextServerVersion,
    gatewayVersion: nextGatewayVersion,
  });

  // Fail when @usine/gateway pin stays at the base workspace version instead of the Next snapshot.
  const serverPkgPath = join(stageDir, "node_modules", "@usine", "server", "package.json");
  const validServerPkg = JSON.parse(readFileSync(serverPkgPath, "utf8"));
  writeFileSync(
    serverPkgPath,
    `${JSON.stringify({ ...validServerPkg, dependencies: { ...validServerPkg.dependencies, "@usine/gateway": "0.4.2" } }, null, 2)}\n`,
  );
  assert.throws(
    () => verifyStagedVersions(stageDir, nextResolved),
    /@usine\/gateway '0\.4\.2', expected '0\.4\.3-next\.42\.gabcdef0\.1\.1'/u,
  );
  writeFileSync(serverPkgPath, `${JSON.stringify(validServerPkg, null, 2)}\n`);

  // Fail when @usine/web dist/build.json retains a stale version.
  writeFileSync(join(webBuildDir, "build.json"), JSON.stringify({ version: "0.10.0" }));
  assert.throws(
    () => verifyStagedVersions(stageDir, nextResolved),
    /@usine\/web dist\/build\.json version mismatch/u,
  );
  writeFileSync(join(webBuildDir, "build.json"), JSON.stringify({ version: nextServerVersion }));

  // Fail when installed @usine/gateway package.json has a mismatched version.
  const gatewayPkgPath = join(stageDir, "node_modules", "@usine", "gateway", "package.json");
  writeFileSync(
    gatewayPkgPath,
    `${JSON.stringify({ name: "@usine/gateway", version: "0.4.2" }, null, 2)}\n`,
  );
  assert.throws(
    () => verifyStagedVersions(stageDir, nextResolved),
    /Staged @usine\/gateway version mismatch/u,
  );
});

test("Windows job failures block publication only when stable requires Windows", (t) => {
  const { jobs } = parse(
    readFileSync(join(rootDir, ".github/workflows/desktop-release.yml"), "utf8"),
  );
  const versioned = jobs["publish-versioned"];
  const guard = versioned.steps.find(({ id }) => id === "guard");
  const scratch = makeScratch(t, "usine-windows-publication-");
  const output = join(scratch, "output");
  const summary = join(scratch, "summary");

  function check(channel, enabled, signed, results, expected) {
    const scenario = JSON.stringify({ channel, enabled, signed, results });
    const needs = Object.fromEntries(
      versioned.needs.map((id) => [id, { result: results[id] ?? "success", outputs: {} }]),
    );
    needs.plan.outputs = { channel, version: "1.0.0" };
    needs["sign-macos"].outputs.signed = "true";
    needs["sign-linux"].outputs.signed = "true";
    needs["sign-windows"].outputs.signed = signed;
    const vars = { WINDOWS_RELEASE_ENABLED: enabled };

    // These expressions compare lowercase strings. Quote hyphenated job IDs for JavaScript.
    function evaluate(expression) {
      const code = expression
        .replace(/^\$\{\{(.*)\}\}$/su, "$1")
        .replace(/needs\.([\w-]+)/gu, "needs['$1']");
      return runInNewContext(code, { needs, vars, cancelled: () => false, toJSON: JSON.stringify });
    }

    assert.equal(evaluate(versioned.if), true, scenario);
    writeFileSync(output, "");
    writeFileSync(summary, "");
    const env = Object.fromEntries(
      Object.entries(guard.env).map(([name, expression]) => [name, evaluate(expression)]),
    );
    const run = spawnSync("bash", ["-c", guard.run], {
      env: { ...process.env, ...env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
      encoding: "utf8",
    });
    const outputs = readFileSync(output, "utf8").trim().split("\n");
    if (expected === "blocked") {
      assert.equal(run.status, 1, scenario);
      assert.match(run.stderr, /Windows/u);
      assert.ok(!outputs.includes("should_publish=true"), scenario);
      return;
    }
    assert.equal(run.status, 0, run.stderr || scenario);
    assert.ok(outputs.includes("should_publish=true"), scenario);
    assert.ok(outputs.includes("include_linux=true"), scenario);
    assert.ok(outputs.includes(`include_windows=${expected === "with Windows"}`), scenario);
    const warning = readFileSync(summary, "utf8");
    for (const id of Object.keys(results)) {
      assert.match(warning, /warning/iu);
      assert.ok(warning.includes(id), scenario);
    }

    needs["publish-versioned"] = { result: "success", outputs: { published: "true" } };
    needs["homebrew-stage"] = { result: "success" };
    const brew = evaluate(jobs.homebrew.if);
    assert.equal(brew, channel === "stable", scenario);
    needs.homebrew = { result: brew ? "success" : "skipped" };
    assert.equal(evaluate(jobs["publish-channel"].if), true, scenario);
  }

  // Without a status function, Actions implicitly requires every upstream job to succeed.
  for (const job of [versioned, jobs.homebrew, jobs["publish-channel"]]) {
    assert.match(job.if, /!cancelled\(\)/u);
  }
  for (const id of Object.keys(jobs).filter((name) => name.includes("windows"))) {
    for (const result of ["failure", "skipped", "cancelled"]) {
      check("next", "true", "true", { [id]: result }, "without Windows");
      check("stable", "true", "true", { [id]: result }, "blocked");
    }
  }
  check(
    "stable",
    "false",
    "",
    { "sign-windows": "failure", "verify-windows": "skipped" },
    "without Windows",
  );
  check("stable", "true", "true", {}, "with Windows");
  check("next", "false", "false", {}, "without Windows");
});

test("Windows verification checks Authenticode on both the installer and the extracted app", () => {
  const { jobs } = parse(
    readFileSync(join(rootDir, ".github/workflows/desktop-release.yml"), "utf8"),
  );
  const verify = jobs["verify-windows"].steps.find(({ run }) =>
    run?.includes("verify-authenticode.ps1"),
  );
  assert.ok(verify, "verify-windows must check signatures");
  assert.match(
    verify.run,
    /foreach \(\$file in @\("\$base-setup\.exe", 'update\/usine-rune\.exe'\)\) \{\s+\.\/\.github\/release\/verify-authenticode\.ps1 -Path \$file -Publisher \$env:USINE_WINDOWS_PUBLISHER/u,
  );
});

test("missing Windows signing values skip publication unless stable requires them", (t) => {
  const { jobs } = parse(
    readFileSync(join(rootDir, ".github/workflows/desktop-release.yml"), "utf8"),
  );
  const credentials = jobs["sign-windows"].steps.find(({ id }) => id === "credentials");
  const scratch = makeScratch(t, "usine-windows-signing-");
  const values = Object.fromEntries(Object.keys(credentials.env).map((name) => [name, "true"]));
  const output = join(scratch, "output");
  const summary = join(scratch, "summary");
  function check(channel, enabled, missing) {
    writeFileSync(output, "");
    writeFileSync(summary, "");
    return spawnSync("bash", ["-eu", "-c", credentials.run], {
      env: {
        ...process.env,
        ...values,
        ...(missing && { [missing]: "false" }),
        CHANNEL: channel,
        WINDOWS_RELEASE_ENABLED: enabled,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
      encoding: "utf8",
    });
  }
  assert.equal(check("stable", "true").status, 0);
  assert.equal(readFileSync(output, "utf8").trim(), "signed=true");
  for (const name of [
    "AZURE_CLIENT_ID",
    "AZURE_TENANT_ID",
    "AZURE_SUBSCRIPTION_ID",
    "AZURE_TRUSTED_SIGNING_ENDPOINT",
    "AZURE_TRUSTED_SIGNING_ACCOUNT_NAME",
    "AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE",
    "USINE_WINDOWS_PUBLISHER",
  ]) {
    assert.equal(check("stable", "true", name).status, 1);
    for (const [channel, enabled] of [
      ["stable", "false"],
      ["next", "true"],
      ["check", "true"],
    ]) {
      assert.equal(check(channel, enabled, name).status, 0);
      assert.equal(readFileSync(output, "utf8").trim(), "signed=false");
      assert.ok(readFileSync(summary, "utf8").includes(name));
    }
  }
});

test("both publication jobs download and verify Windows files only when included", () => {
  const { jobs } = parse(
    readFileSync(join(rootDir, ".github/workflows/desktop-release.yml"), "utf8"),
  );
  const versioned = jobs["publish-versioned"];
  for (const job of [versioned, jobs["publish-channel"]]) {
    const downloads = job.steps.filter((step) =>
      step.with?.name?.startsWith("desktop-signed-windows-"),
    );
    assert.deepEqual(downloads.map((step) => step.with.name).sort(), [
      "desktop-signed-windows-arm64",
      "desktop-signed-windows-x64",
    ]);
    for (const step of downloads) assert.match(step.if, /outputs\.include_windows == 'true'/u);
    const publish = job.steps.find(({ run }) => run?.includes("publish-github-release.sh"));
    assert.match(
      publish.run,
      /if \[ "\$USINE_INCLUDE_WINDOWS" = "true" \]; then\s+USINE_DIGESTS=.*desktop-signed-windows-x64=.*desktop-signed-windows-arm64=/u,
    );
  }
});

test("desktop-release.yml enforces strict build/sign/publish trust boundaries and SHA-pinned actions", () => {
  const desktopText = readFileSync(join(rootDir, ".github/workflows/desktop-release.yml"), "utf8");
  const desktop = parse(desktopText);

  assert.deepEqual(desktop.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(desktop.on.workflow_call.inputs).sort(), [
    "channel",
    "commit_sha",
    "version",
  ]);
  assert.deepEqual(desktop.on.workflow_dispatch.inputs.channel.options, ["check"]);

  const unprivilegedJobs = [
    "plan",
    "stage-server",
    "build-macos-arm64",
    "build-macos-x64",
    "verify-macos",
    "build-linux-x64",
    "build-linux-arm64",
    "verify-linux",
    "build-windows-x64",
    "build-windows-arm64",
    "windows-setup-engine",
    "windows-installers",
    "verify-windows",
    "homebrew-stage",
  ];
  const privilegedJobs = [
    "sign-macos",
    "sign-linux",
    "sign-windows",
    "sign-windows-engine",
    "sign-windows-installers",
    "publish-versioned",
    "homebrew",
    "publish-channel",
  ];

  assert.deepEqual(
    Object.keys(desktop.jobs).sort(),
    [...unprivilegedJobs, ...privilegedJobs].sort(),
  );

  for (const [jobName, job] of Object.entries(desktop.jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses) {
        assert.match(
          step.uses,
          /^[^@]+@[0-9a-f]{40}$/u,
          `${jobName}: action must be pinned by 40-char commit SHA (${step.uses})`,
        );
      }
      if (step.run) {
        assert.doesNotMatch(
          step.run,
          /\$\{\{/u,
          `${jobName}: pass GitHub expressions through env instead of interpolating into run`,
        );
      }
    }
  }

  for (const jobName of unprivilegedJobs) {
    const job = desktop.jobs[jobName];
    const serialized = JSON.stringify(job);
    assert.equal(job.environment, undefined, `${jobName} must not attach an environment`);
    assert.doesNotMatch(serialized, /\bsecrets\./u, `${jobName} must not reference secrets`);
    assert.equal(
      job.permissions?.["id-token"],
      undefined,
      `${jobName} must not request id-token permission`,
    );
  }

  // Each macOS build job emits its own independent digest (matrix jobs clobber outputs across legs).
  for (const jobName of ["build-macos-arm64", "build-macos-x64"]) {
    const job = desktop.jobs[jobName];
    assert.equal(job.strategy?.matrix, undefined, `${jobName} must not use a matrix with outputs`);
    assert.equal(job.outputs?.digest, "${{ steps.checksums.outputs.digest }}");
    const buildSteps = job.steps;
    const cargoStep = buildSteps.find(({ run }) => run?.includes("cargo build"));
    assert.ok(cargoStep, `${jobName} runs cargo build`);
    assert.equal(cargoStep.env.USINE_RELEASE, "${{ needs.plan.outputs.version }}");
    assert.equal(cargoStep.env.USINE_API_CONTRACT_HASH, "${{ needs.plan.outputs.contract }}");
    assert.equal(cargoStep.env.USINE_BUILD_CHANNEL, "${{ needs.plan.outputs.build_channel }}");
    assert.equal(cargoStep.env.USINE_SIGNING_TEAM, "${{ vars.APPLE_TEAM_ID }}");
    assert.ok(
      buildSteps.some(({ run }) => run?.includes(".github/release/write-checksums.sh")),
      `${jobName} computes SHA256SUMS digest`,
    );
  }

  // Each Linux build job emits its own independent digest and delegates to build-linux-release.sh.
  const buildLinuxScriptText = readFileSync(buildLinuxReleaseScript, "utf8");
  assert.match(buildLinuxScriptText, /build\.Dockerfile/u);
  assert.match(buildLinuxScriptText, /check-glibc-floor\.sh/u);
  assert.match(buildLinuxScriptText, /package-linux\.sh/u);
  assert.match(buildLinuxScriptText, /--smoke-test/u);
  for (const jobName of ["build-linux-x64", "build-linux-arm64"]) {
    const job = desktop.jobs[jobName];
    assert.equal(job.strategy?.matrix, undefined, `${jobName} must not use a matrix with outputs`);
    assert.equal(job.outputs?.digest, "${{ steps.checksums.outputs.digest }}");
    const buildStep = job.steps.find(({ run }) =>
      run?.includes("apps/rune/scripts/build-linux-release.sh"),
    );
    assert.ok(buildStep, `${jobName} invokes apps/rune/scripts/build-linux-release.sh`);
    assert.equal(buildStep.env.USINE_RELEASE, "${{ needs.plan.outputs.version }}");
    assert.equal(buildStep.env.USINE_API_CONTRACT_HASH, "${{ needs.plan.outputs.contract }}");
    assert.equal(buildStep.env.USINE_BUILD_CHANNEL, "${{ needs.plan.outputs.build_channel }}");
    assert.equal(buildStep.env.USINE_LINUX_SIGNING_KEY, "${{ vars.USINE_LINUX_SIGNING_KEY }}");
  }

  // verify-linux uses verify-linux-artifacts.sh (file-based grep, immune to pipefail SIGPIPE).
  const verifyLinuxStep = desktop.jobs["verify-linux"].steps.find(({ run }) =>
    run?.includes(".github/release/verify-linux-artifacts.sh"),
  );
  assert.ok(verifyLinuxStep, "verify-linux invokes verify-linux-artifacts.sh");
  const verifyLinuxScriptText = readFileSync(verifyLinuxArtifactsScript, "utf8");
  assert.doesNotMatch(verifyLinuxScriptText, /tar -tzf.*\|\s*grep/u);
  assert.doesNotMatch(verifyLinuxScriptText, /dpkg-deb.*\|\s*grep/u);

  for (const jobName of privilegedJobs) {
    const job = desktop.jobs[jobName];
    assert.equal(job.environment, "release", `${jobName} must run in environment: release`);
    if (jobName.startsWith("sign-windows")) {
      assert.deepEqual(job.permissions, { contents: "read", "id-token": "write" });
      const verify = job.steps.findIndex(({ run }) => run?.includes("verify-artifacts.sh"));
      const login = job.steps.findIndex(({ uses }) => uses?.startsWith("azure/login@"));
      const sign = job.steps.findIndex(({ uses }) =>
        uses?.startsWith("azure/artifact-signing-action@"),
      );
      assert.ok(
        verify >= 0 && verify < login && login < sign,
        `${jobName} verifies before Azure login and signing`,
      );
    } else {
      assert.equal(
        job.permissions?.["id-token"],
        undefined,
        `${jobName} must not request id-token permission`,
      );
    }

    const checkout = job.steps.find(({ uses }) => uses?.startsWith("actions/checkout@"));
    assert.ok(checkout, `${jobName} must checkout .github/release`);
    assert.equal(
      checkout.with["sparse-checkout"],
      ".github/release",
      `${jobName} must sparse-checkout ONLY .github/release`,
    );
    assert.equal(checkout.with["sparse-checkout-cone-mode"], false);
    assert.equal(checkout.with["persist-credentials"], false);

    const allRun = job.steps.map(({ run }) => run ?? "").join("\n");
    assert.doesNotMatch(allRun, /GITHUB_ENV/u, `${jobName} must never write secrets to GITHUB_ENV`);
    assert.match(
      allRun,
      /\.github\/release\/verify-artifacts\.sh/u,
      `${jobName} must verify artifact digests before acting on them`,
    );
  }

  // Only the single signing step in sign-macos receives Apple signing secrets.
  const signStepsWithSecrets = desktop.jobs["sign-macos"].steps.filter((step) =>
    /\bsecrets\./u.test(JSON.stringify(step)),
  );
  assert.equal(signStepsWithSecrets.length, 1);
  assert.equal(signStepsWithSecrets[0].id, "sign");
  assert.match(signStepsWithSecrets[0].run, /USINE_CHANNEL.*stable/u);
  assert.match(signStepsWithSecrets[0].run, /signed=false/u);

  // Only the single signing step in sign-linux receives the Ed25519 private key secret.
  const signLinuxStepsWithSecrets = desktop.jobs["sign-linux"].steps.filter((step) =>
    /\bsecrets\./u.test(JSON.stringify(step)),
  );
  assert.equal(signLinuxStepsWithSecrets.length, 1);
  assert.equal(signLinuxStepsWithSecrets[0].id, "sign");
  assert.match(signLinuxStepsWithSecrets[0].run, /USINE_CHANNEL.*stable/u);
  assert.match(signLinuxStepsWithSecrets[0].run, /signed=false/u);

  // Only publish-versioned and publish-channel have contents: write.
  assert.deepEqual(desktop.jobs["publish-versioned"].permissions, { contents: "write" });
  assert.deepEqual(desktop.jobs["publish-channel"].permissions, { contents: "write" });
  assert.deepEqual(desktop.jobs["sign-macos"].permissions, { contents: "read" });
  assert.deepEqual(desktop.jobs["sign-linux"].permissions, { contents: "read" });
  assert.deepEqual(desktop.jobs.homebrew.permissions, { contents: "read" });
  assert.match(desktop.jobs["publish-versioned"].if, /needs\.plan\.outputs\.channel != 'check'/u);

  // publish-versioned -> homebrew -> publish-channel ordering guarantees stable.json never
  // advertises Homebrew unless the tap push actually succeeded.
  assert.ok(desktop.jobs.homebrew.needs.includes("publish-versioned"));
  assert.equal(desktop.jobs.homebrew.outputs?.pushed, "${{ steps.push.outputs.pushed }}");
  assert.ok(desktop.jobs["publish-channel"].needs.includes("publish-versioned"));
  assert.ok(desktop.jobs["publish-channel"].needs.includes("homebrew"));
  assert.match(
    desktop.jobs["publish-channel"].if,
    /needs\.plan\.outputs\.channel != 'stable' \|\| needs\.homebrew\.result == 'success'/u,
  );
  const publishChannelStep = desktop.jobs["publish-channel"].steps.find(({ run }) =>
    run?.includes("generate-manifest.mjs"),
  );
  assert.ok(publishChannelStep, "publish-channel generates channel manifest");
  assert.equal(publishChannelStep.env.HOMEBREW_CASK_ENABLED, "${{ vars.HOMEBREW_CASK_ENABLED }}");
  assert.equal(publishChannelStep.env.HOMEBREW_PUSHED, "${{ needs.homebrew.outputs.pushed }}");
  assert.equal(
    publishChannelStep.env.USINE_LINUX_SIGNING_KEY,
    "${{ vars.USINE_LINUX_SIGNING_KEY }}",
  );
  assert.match(publishChannelStep.run, /HOMEBREW_CASK_ENABLED.*true.*HOMEBREW_PUSHED.*true/u);
  assert.match(publishChannelStep.run, /publish-github-release\.sh --phase channel/u);

  const publishVersionedStep = desktop.jobs["publish-versioned"].steps.find(({ run }) =>
    run?.includes("publish-github-release.sh"),
  );
  assert.ok(publishVersionedStep, "publish-versioned runs publish-github-release.sh");
  assert.equal(
    publishVersionedStep.env.USINE_LINUX_SIGNING_KEY,
    "${{ vars.USINE_LINUX_SIGNING_KEY }}",
  );
  assert.match(publishVersionedStep.run, /publish-github-release\.sh --phase versioned/u);

  // homebrew-stage must lint a Casks/usine.rb path without --cask (brew style --cask rejects paths).
  const homebrewStageRun = desktop.jobs["homebrew-stage"].steps
    .map(({ run }) => run ?? "")
    .join("\n");
  assert.match(homebrewStageRun, /\/Casks"/u);
  assert.match(homebrewStageRun, /brew style "\$lint_dir\/usine\.rb"/u);
  assert.doesNotMatch(homebrewStageRun, /brew style --cask/u);

  // homebrew fails closed if HOMEBREW_CASK_ENABLED is true and deploy key is missing.
  const homebrewPushStep = desktop.jobs.homebrew.steps.find(({ run }) =>
    run?.includes("push-homebrew.sh"),
  );
  assert.ok(homebrewPushStep, "homebrew runs push-homebrew.sh");
  assert.equal(homebrewPushStep.env.HOMEBREW_CASK_ENABLED, "${{ vars.HOMEBREW_CASK_ENABLED }}");
  assert.match(homebrewPushStep.run, /HOMEBREW_CASK_ENABLED.*true/u);
  assert.match(homebrewPushStep.run, /pushed=false/u);
  assert.match(homebrewPushStep.run, /pushed=true/u);
});

test("render-homebrew-cask.sh and push-homebrew.sh render valid casks and push idempotently", (t) => {
  const scratch = makeScratch(t, "usine-homebrew-test-");
  const caskPath = join(scratch, "Casks", "usine.rb");
  const armSha = "a".repeat(64);
  const x64Sha = "b".repeat(64);

  const renderOk = spawnSync(
    "bash",
    [
      renderHomebrewCaskScript,
      "--version",
      "0.10.0",
      "--arm64-url",
      "https://github.com/basaltbytes/usine/releases/download/desktop-v0.10.0/usine-0.10.0-macos-arm64.dmg",
      "--arm64-sha256",
      armSha,
      "--x64-url",
      "https://github.com/basaltbytes/usine/releases/download/desktop-v0.10.0/usine-0.10.0-macos-x64.dmg",
      "--x64-sha256",
      x64Sha,
      "--out",
      caskPath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(renderOk.status, 0, renderOk.stderr);

  const rendered = readFileSync(caskPath, "utf8");
  assert.match(rendered, /arch arm: "arm64", intel: "x64"/u);
  assert.match(rendered, /version "0\.10\.0"/u);
  assert.match(
    rendered,
    /url "https:\/\/github\.com\/basaltbytes\/usine\/releases\/download\/desktop-v#\{version\}\/usine-#\{version\}-macos-#\{arch\}\.dmg"/u,
  );
  assert.match(rendered, /homepage "https:\/\/usine\.dev\/"/u);
  assert.match(rendered, /depends_on macos: :sonoma/u);
  assert.doesNotMatch(rendered, /@[A-Z0-9_]+@/u);

  // Reject mismatched DMG URL version or arch.
  const badUrl = spawnSync(
    "bash",
    [
      renderHomebrewCaskScript,
      "--version",
      "0.10.0",
      "--arm64-url",
      "https://github.com/basaltbytes/usine/releases/download/desktop-v0.9.0/usine-0.9.0-macos-arm64.dmg",
      "--arm64-sha256",
      armSha,
      "--x64-sha256",
      x64Sha,
      "--out",
      join(scratch, "bad.rb"),
    ],
    { encoding: "utf8" },
  );
  assert.notEqual(badUrl.status, 0);

  // Push rendered cask to a local bare tap repository and verify idempotency.
  const bareTap = join(scratch, "homebrew-tap.git");
  const seedDir = join(scratch, "seed");
  assert.equal(spawnSync("git", ["init", "--bare", "--initial-branch=main", bareTap]).status, 0);
  assert.equal(spawnSync("git", ["clone", bareTap, seedDir]).status, 0);
  assert.equal(spawnSync("git", ["-C", seedDir, "config", "user.name", "Test"]).status, 0);
  assert.equal(
    spawnSync("git", ["-C", seedDir, "config", "user.email", "test@example.com"]).status,
    0,
  );
  writeFileSync(join(seedDir, "README.md"), "# homebrew-tap\n");
  assert.equal(spawnSync("git", ["-C", seedDir, "add", "README.md"]).status, 0);
  assert.equal(spawnSync("git", ["-C", seedDir, "commit", "-m", "init"]).status, 0);
  assert.equal(spawnSync("git", ["-C", seedDir, "push", "origin", "main"]).status, 0);

  const pushEnv = {
    ...process.env,
    HOMEBREW_TAP_DEPLOY_KEY: "dummy-key-unused-for-local-path",
    HOMEBREW_TAP_REPO: bareTap,
    HOMEBREW_TAP_BRANCH: "main",
  };
  const pushFirst = spawnSync("bash", [pushHomebrewScript, caskPath, "0.10.0"], {
    encoding: "utf8",
    env: pushEnv,
  });
  assert.equal(pushFirst.status, 0, pushFirst.stderr);
  assert.match(pushFirst.stdout, /Pushed Casks\/usine\.rb \(0\.10\.0\)/u);

  const tapContent = spawnSync("git", ["--git-dir", bareTap, "show", "main:Casks/usine.rb"], {
    encoding: "utf8",
  });
  assert.equal(tapContent.status, 0, tapContent.stderr);
  assert.equal(tapContent.stdout, rendered);

  const pushSecond = spawnSync("bash", [pushHomebrewScript, caskPath, "0.10.0"], {
    encoding: "utf8",
    env: pushEnv,
  });
  assert.equal(pushSecond.status, 0, pushSecond.stderr);
  assert.match(pushSecond.stdout, /already up to date/u);
});

test("package-linux.sh and install-linux.sh bundle resources, verify Ed25519 signatures, and reject unsafe versions", (t) => {
  const scratch = makeScratch(t, "usine-linux-install-test-");
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const target = `linux-${arch}`;

  // Stage fake Linux binary, bundled node, and bundled server payload.
  const fakeBin = join(scratch, "usine-rune");
  writeFileSync(fakeBin, "#!/bin/sh\necho usine-linux\n", { mode: 0o755 });

  const nodeDir = join(scratch, "node");
  mkdirSync(join(nodeDir, "bin"), { recursive: true });
  writeFileSync(join(nodeDir, "bin", "node"), "#!/bin/sh\necho node\n", { mode: 0o755 });
  writeFileSync(join(nodeDir, "LICENSE"), "MIT\n");

  const serverDir = join(scratch, "server");
  mkdirSync(join(serverDir, "node_modules", "@usine", "server", "dist"), { recursive: true });
  writeFileSync(join(serverDir, "node_modules", "@usine", "server", "dist", "main.js"), "// main");

  const pkgOut = join(scratch, "pkg-out");
  const pkgRun = spawnSync(
    "bash",
    [
      packageLinuxScript,
      "--binary",
      fakeBin,
      "--version",
      "0.10.0",
      "--arch",
      arch,
      "--node-dir",
      nodeDir,
      "--server-dir",
      serverDir,
      "--out-dir",
      pkgOut,
      "--skip-nfpm",
    ],
    { encoding: "utf8" },
  );
  assert.equal(pkgRun.status, 0, pkgRun.stderr);

  const tarball = join(pkgOut, `usine-0.10.0-${target}.tar.gz`);
  assert.ok(existsSync(tarball));

  // Sign tarball with an ephemeral Ed25519 keypair.
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privPemPath = join(scratch, "ed25519-priv.pem");
  writeFileSync(privPemPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const pubHex = pubDer.subarray(pubDer.length - 32).toString("hex");
  const sigPath = `${tarball}.sig`;
  const signRun = spawnSync(
    "bash",
    [join(releaseDir, "sign-linux.sh"), tarball, privPemPath, sigPath],
    {
      encoding: "utf8",
    },
  );
  assert.equal(signRun.status, 0, signRun.stderr);

  // Build local file:// manifest pointing to tarball + signature.
  const tarBytes = readFileSync(tarball);
  const tarSha = createHash("sha256").update(tarBytes).digest("hex");
  const manifestPath = join(scratch, "stable.json");
  const writeManifest = (version) =>
    writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        app: "usine",
        artifact: "desktop",
        channel: "stable",
        release: {
          version,
          published_at: "2026-12-15T00:00:00Z",
          notes_url: "https://github.com/basaltbytes/usine/releases/tag/desktop-v0.10.0",
          rollout_percent: 100,
          required: false,
          targets: {
            [target]: {
              url: `file://${tarball}`,
              size: tarBytes.length,
              sha256: tarSha,
            },
            [`${target}-sig`]: {
              url: `file://${sigPath}`,
              size: readFileSync(sigPath).length,
              sha256: createHash("sha256").update(readFileSync(sigPath)).digest("hex"),
            },
          },
          distributions: [{ kind: "direct" }],
        },
      }),
    );

  writeManifest("0.10.0");

  const installRoot = join(scratch, "install-root");
  const binDir = join(scratch, "bin");
  const appsDir = join(scratch, "apps");
  const iconsDir = join(scratch, "icons");

  const installRun = spawnSync("sh", [installLinuxScript, "--channel", "stable"], {
    encoding: "utf8",
    env: {
      ...process.env,
      USINE_MANIFEST_URL: `file://${manifestPath}`,
      USINE_LINUX_PUBLIC_KEY_HEX: pubHex,
      USINE_INSTALL_ROOT: installRoot,
      USINE_BIN_DIR: binDir,
      USINE_APPLICATIONS_DIR: appsDir,
      USINE_ICONS_DIR: iconsDir,
    },
  });
  assert.equal(installRun.status, 0, installRun.stderr);
  assert.ok(existsSync(join(installRoot, "current", "usine-rune")));
  assert.ok(existsSync(join(installRoot, "current", "resources", "node", "bin", "node")));
  assert.ok(
    existsSync(
      join(
        installRoot,
        "current",
        "resources",
        "server",
        "node_modules",
        "@usine",
        "server",
        "dist",
        "main.js",
      ),
    ),
  );
  assert.ok(existsSync(join(iconsDir, "scalable", "apps", "usine.svg")));
  assert.ok(existsSync(join(iconsDir, "512x512", "apps", "usine.png")));
  assert.ok(existsSync(join(appsDir, "dev.usine.desktop.desktop")));

  const receipt = JSON.parse(readFileSync(join(installRoot, "install.json"), "utf8"));
  assert.equal(receipt.version, "0.10.0");
  assert.equal(receipt.sha256, tarSha);

  // Render install-linux.sh with the embedded public key (matching publish-github-release.sh)
  // and execute it in a clean env with NO USINE_LINUX_PUBLIC_KEY_* environment variables.
  const renderedInstaller = join(scratch, "rendered-install-linux.sh");
  const renderInstallerRun = runScript(renderInstallLinuxScript, [pubHex, renderedInstaller]);
  assert.equal(renderInstallerRun.status, 0, renderInstallerRun.stderr);

  const cleanInstallRoot = join(scratch, "clean-install-root");
  const cleanBinDir = join(scratch, "clean-bin");
  const cleanAppsDir = join(scratch, "clean-apps");
  const cleanIconsDir = join(scratch, "clean-icons");
  const cleanEnvInstall = spawnSync("sh", [renderedInstaller, "--channel", "stable"], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: scratch,
      TMPDIR: scratch,
      USINE_MANIFEST_URL: `file://${manifestPath}`,
      USINE_INSTALL_ROOT: cleanInstallRoot,
      USINE_BIN_DIR: cleanBinDir,
      USINE_APPLICATIONS_DIR: cleanAppsDir,
      USINE_ICONS_DIR: cleanIconsDir,
    },
  });
  assert.equal(cleanEnvInstall.status, 0, cleanEnvInstall.stderr);
  assert.ok(existsSync(join(cleanInstallRoot, "current", "usine-rune")));
  const cleanReceipt = JSON.parse(readFileSync(join(cleanInstallRoot, "install.json"), "utf8"));
  assert.equal(cleanReceipt.version, "0.10.0");
  assert.equal(cleanReceipt.sha256, tarSha);

  // Reject path-traversal version string in manifest before touching filesystem.
  writeManifest("../../evil");
  const badVerRun = spawnSync("sh", [installLinuxScript, "--channel", "stable"], {
    encoding: "utf8",
    env: {
      ...process.env,
      USINE_MANIFEST_URL: `file://${manifestPath}`,
      USINE_LINUX_PUBLIC_KEY_HEX: pubHex,
      USINE_INSTALL_ROOT: installRoot,
      USINE_BIN_DIR: binDir,
      USINE_APPLICATIONS_DIR: appsDir,
      USINE_ICONS_DIR: iconsDir,
    },
  });
  assert.notEqual(badVerRun.status, 0);
  assert.match(badVerRun.stderr, /unsafe version/u);
});

test("verify-linux-artifacts.sh verifies large 3500-file archives without pipefail SIGPIPE", (t) => {
  const scratch = makeScratch(t, "usine-verify-linux-sigpipe-");
  const version = "0.10.0";
  const stageRoot = join(scratch, "tar-stage");
  mkdirSync(join(stageRoot, "resources", "node", "bin"), { recursive: true });
  mkdirSync(join(stageRoot, "resources", "server", "node_modules", "@usine", "server", "dist"), {
    recursive: true,
  });
  mkdirSync(join(stageRoot, "resources", "server", "node_modules", "many-files"), {
    recursive: true,
  });
  writeFileSync(join(stageRoot, "usine-rune"), "bin", { mode: 0o755 });
  writeFileSync(join(stageRoot, "resources", "node", "bin", "node"), "node", { mode: 0o755 });
  writeFileSync(
    join(stageRoot, "resources", "server", "node_modules", "@usine", "server", "dist", "main.js"),
    "// main\n",
  );
  // Create 3,500 files so `tar -tzf` output exceeds OS pipe buffer sizes (>200 KiB).
  for (let i = 0; i < 3500; i += 1) {
    writeFileSync(
      join(
        stageRoot,
        "resources",
        "server",
        "node_modules",
        "many-files",
        `file-${String(i).padStart(4, "0")}.js`,
      ),
      "x",
    );
  }

  const signedRoot = join(scratch, "signed");
  const x64Dir = join(signedRoot, "desktop-signed-linux-x64");
  mkdirSync(x64Dir, { recursive: true });
  const tarball = join(x64Dir, `usine-${version}-linux-x64.tar.gz`);
  const tarRun = spawnSync("tar", ["-czf", tarball, "-C", stageRoot, "usine-rune", "resources"], {
    encoding: "utf8",
  });
  assert.equal(tarRun.status, 0, tarRun.stderr);

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privPem = join(scratch, "priv.pem");
  writeFileSync(privPem, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const pubHex = pubDer.subarray(pubDer.length - 32).toString("hex");

  const sigFile = `${tarball}.sig`;
  const signRun = runScript(signLinuxScript, [tarball, privPem, sigFile]);
  assert.equal(signRun.status, 0, signRun.stderr);

  writeFileSync(join(x64Dir, `usine-${version}-linux-x64.deb`), "fake-deb");
  writeFileSync(join(x64Dir, `usine-${version}-linux-x64.rpm`), "fake-rpm");

  const sumRun = runScript(writeChecksumsScript, [x64Dir]);
  assert.equal(sumRun.status, 0, sumRun.stderr);
  const digest = sumRun.stdout.trim();

  // Stub dpkg-deb emitting >3,500 lines (>250 KiB) so pipe-based grep -q would SIGPIPE.
  const stubBin = join(scratch, "stub-bin");
  mkdirSync(stubBin);
  writeFileSync(
    join(stubBin, "dpkg-deb"),
    `#!/bin/sh
echo "-rwxr-xr-x root/root 100 /usr/lib/usine/usine-rune"
echo "lrwxrwxrwx root/root 0 /usr/bin/usine-rune -> /usr/lib/usine/usine-rune"
echo "-rwxr-xr-x root/root 100 /usr/lib/usine/resources/node/bin/node"
echo "-rw-r--r-- root/root 100 /usr/share/applications/dev.usine.desktop.desktop"
i=0
while [ "$i" -lt 3500 ]; do
  echo "-rw-r--r-- root/root 10 /usr/lib/usine/resources/server/node_modules/pkg/entry-$i.js"
  i=$((i + 1))
done
`,
    { mode: 0o755 },
  );

  const verifyRun = runScript(verifyLinuxArtifactsScript, [signedRoot], {
    PATH: `${stubBin}:${process.env.PATH}`,
    VERSION: version,
    USINE_LINUX_SIGNING_KEY: pubHex,
    USINE_DIGESTS: `desktop-signed-linux-x64=${digest}`,
    USINE_VERIFY_ARCHES: "x64",
  });
  assert.equal(verifyRun.status, 0, verifyRun.stderr);
  assert.match(verifyRun.stdout, /Verified signed Linux artifacts/u);
});

test("publish-github-release.sh embeds the Ed25519 key, reconciles managed assets, and preserves separate attachments", (t) => {
  const scratch = makeScratch(t, "usine-publish-phase-test-");
  const { publicKey } = generateKeyPairSync("ed25519");
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const pubHex = pubDer.subarray(pubDer.length - 32).toString("hex");

  const artifactsDir = join(scratch, "artifacts");
  const legDir = join(artifactsDir, "desktop-signed-macos-arm64");
  mkdirSync(legDir, { recursive: true });
  writeFileSync(join(legDir, "usine-0.10.0-macos-arm64.zip"), "zip-bytes");
  const manifestFile = join(scratch, "stable.json");
  writeFileSync(manifestFile, '{"schema":1}\n');

  // Stub `gh` storing uploaded files by release tag so upload, view, delete-asset, edit, and download work locally.
  const storeDir = join(scratch, "gh-store");
  mkdirSync(storeDir, { recursive: true });
  const stubBin = join(scratch, "stub-bin");
  mkdirSync(stubBin);
  writeFileSync(
    join(stubBin, "gh"),
    `#!/usr/bin/env bash
set -euo pipefail
store="${storeDir}"
if [ "$1" = "api" ]; then
  exit 0
fi
if [ "$1" = "release" ] && [ "$2" = "view" ]; then
  tag="$3"
  shift 3
  [ -d "$store/$tag" ] || exit 1
  json_field=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --json) json_field="$2"; shift 2 ;;
      --repo) shift 2 ;;
      *) shift ;;
    esac
  done
  if [ "$json_field" = "assets" ]; then
    if [ "\${STUB_GH_FAIL_VIEW_ASSETS:-0}" = "1" ]; then
      echo "simulated view --json assets failure" >&2
      exit 1
    fi
    printf '{"assets":['
    first=1
    while IFS= read -r file_path; do
      [ -n "$file_path" ] || continue
      name=$(basename "$file_path")
      if [ "$first" -eq 0 ]; then
        printf ','
      fi
      printf '{"name":"%s"}' "$name"
      first=0
    done < <(find "$store/$tag" -mindepth 1 -maxdepth 1 -type f | LC_ALL=C sort)
    printf ']}\\n'
  fi
  exit 0
fi
if [ "$1" = "release" ] && [ "$2" = "create" ]; then
  tag="$3"
  shift 3
  mkdir -p "$store/$tag"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --repo|--target|--title|--notes) shift 2 ;;
      --generate-notes|--latest|--latest=false|--prerelease) shift ;;
      *) cp "$1" "$store/$tag/$(basename "$1")"; shift ;;
    esac
  done
  exit 0
fi
if [ "$1" = "release" ] && [ "$2" = "upload" ]; then
  tag="$3"
  shift 3
  [ -d "$store/$tag" ] || exit 1
  clobber=0
  files=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --repo) shift 2 ;;
      --clobber) clobber=1; shift ;;
      *) files+=("$1"); shift ;;
    esac
  done
  [ "\${#files[@]}" -gt 0 ] || { echo "no files passed to upload" >&2; exit 1; }
  for file in "\${files[@]}"; do
    dest="$store/$tag/$(basename "$file")"
    if [ "$clobber" -eq 0 ] && [ -e "$dest" ]; then
      echo "asset already exists: $(basename "$file")" >&2
      exit 1
    fi
    cp "$file" "$dest"
  done
  exit 0
fi
if [ "$1" = "release" ] && [ "$2" = "edit" ]; then
  tag="$3"
  shift 3
  [ -d "$store/$tag" ] || exit 1
  exit 0
fi
if [ "$1" = "release" ] && [ "$2" = "delete-asset" ]; then
  tag="$3"
  asset="$4"
  shift 4
  if [ -n "\${STUB_GH_DELETE_LOG:-}" ]; then
    printf '%s %s\\n' "$tag" "$asset" >> "$STUB_GH_DELETE_LOG"
  fi
  [ -d "$store/$tag" ] || exit 1
  yes=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --repo) shift 2 ;;
      --yes|-y) yes=1; shift ;;
      *) shift ;;
    esac
  done
  [ "$yes" -eq 1 ] || { echo "missing --yes flag" >&2; exit 1; }
  if [ "\${STUB_GH_FAIL_DELETE_ASSET:-0}" = "1" ]; then
    echo "simulated delete-asset failure" >&2
    exit 1
  fi
  if [ "\${STUB_GH_IGNORE_DELETE_ASSET:-0}" = "1" ]; then
    exit 0
  fi
  [ -f "$store/$tag/$asset" ] || { echo "asset not found: $asset" >&2; exit 1; }
  rm -f "$store/$tag/$asset"
  exit 0
fi
if [ "$1" = "release" ] && [ "$2" = "download" ]; then
  tag="$3"
  shift 3
  dir=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --dir) dir="$2"; shift 2 ;;
      --repo) shift 2 ;;
      *) shift ;;
    esac
  done
  cp "$store/$tag"/* "$dir/"
  exit 0
fi
echo "unexpected gh invocation: $*" >&2
exit 1
`,
    { mode: 0o755 },
  );

  const commonEnv = {
    PATH: `${stubBin}:${process.env.PATH}`,
    GH_TOKEN: "test-token",
    GITHUB_REPOSITORY: "basaltbytes/usine",
    USINE_CHANNEL: "stable",
    USINE_VERSION: "0.10.0",
    USINE_COMMIT_SHA: "a".repeat(40),
    USINE_RELEASE_TAG: "desktop-v0.10.0",
    USINE_CHANNEL_TAG: "desktop-stable",
    USINE_INCLUDE_LINUX: "true",
    USINE_LINUX_SIGNING_KEY: pubHex,
  };

  const versionedRun = runScript(publishGithubReleaseScript, ["--phase", "versioned"], {
    ...commonEnv,
    USINE_ARTIFACTS_DIR: artifactsDir,
  });
  assert.equal(versionedRun.status, 0, versionedRun.stderr);
  assert.ok(existsSync(join(storeDir, "desktop-v0.10.0", "install-linux.sh")));
  assert.ok(
    !existsSync(join(storeDir, "desktop-stable")),
    "versioned phase must not publish channel release",
  );

  const channelRun = runScript(publishGithubReleaseScript, ["--phase", "channel"], {
    ...commonEnv,
    USINE_MANIFEST_FILE: manifestFile,
  });
  assert.equal(channelRun.status, 0, channelRun.stderr);
  assert.ok(existsSync(join(storeDir, "desktop-stable", "stable.json")));
  assert.ok(existsSync(join(storeDir, "desktop-stable", "install-linux.sh")));

  const versionedInstaller = readFileSync(
    join(storeDir, "desktop-v0.10.0", "install-linux.sh"),
    "utf8",
  );
  const channelInstaller = readFileSync(
    join(storeDir, "desktop-stable", "install-linux.sh"),
    "utf8",
  );
  assert.equal(versionedInstaller, channelInstaller);
  assert.match(versionedInstaller, /BEGIN PUBLIC KEY/u);
  assert.doesNotMatch(versionedInstaller, /^DEFAULT_PUBLIC_KEY_PEM=""$/mu);

  // Fresh versioned Next release without Linux omits install-linux.sh from both assets and SHA256SUMS.
  const nextV1Env = {
    ...commonEnv,
    USINE_CHANNEL: "next",
    USINE_VERSION: "0.10.1-next.1.gabcdef1.1.1",
    USINE_RELEASE_TAG: "desktop-v0.10.1-next.1.gabcdef1.1.1",
    USINE_CHANNEL_TAG: "desktop-next",
    USINE_INCLUDE_LINUX: "false",
    USINE_LINUX_SIGNING_KEY: "",
  };
  const nextVersioned = runScript(publishGithubReleaseScript, ["--phase", "versioned"], {
    ...nextV1Env,
    USINE_ARTIFACTS_DIR: artifactsDir,
  });
  assert.equal(nextVersioned.status, 0, nextVersioned.stderr);
  assert.ok(!existsSync(join(storeDir, "desktop-v0.10.1-next.1.gabcdef1.1.1", "install-linux.sh")));
  assert.doesNotMatch(
    readFileSync(join(storeDir, "desktop-v0.10.1-next.1.gabcdef1.1.1", "SHA256SUMS"), "utf8"),
    /install-linux\.sh/u,
  );

  // Re-publishing an existing versioned release with Linux omitted removes stale install-linux.sh.
  const versionedNoLinux = runScript(publishGithubReleaseScript, ["--phase", "versioned"], {
    ...commonEnv,
    USINE_INCLUDE_LINUX: "false",
    USINE_LINUX_SIGNING_KEY: "",
    USINE_ARTIFACTS_DIR: artifactsDir,
  });
  assert.equal(versionedNoLinux.status, 0, versionedNoLinux.stderr);
  assert.ok(!existsSync(join(storeDir, "desktop-v0.10.0", "install-linux.sh")));
  assert.doesNotMatch(
    readFileSync(join(storeDir, "desktop-v0.10.0", "SHA256SUMS"), "utf8"),
    /install-linux\.sh/u,
  );

  // Existing desktop-next published first with Linux enabled, then republished at a newer Next version
  // with USINE_INCLUDE_LINUX=false must update next.json + SHA256SUMS and remove stale install-linux.sh.
  const nextManifestV1File = join(scratch, "next-v1.json");
  const nextManifestV1Text =
    '{"schema":1,"channel":"next","release":{"version":"0.10.1-next.1.gabcdef1.1.1","targets":{"linux-x64":{}}}}\n';
  writeFileSync(nextManifestV1File, nextManifestV1Text);

  const nextChannelWithLinux = runScript(publishGithubReleaseScript, ["--phase", "channel"], {
    ...nextV1Env,
    USINE_INCLUDE_LINUX: "true",
    USINE_LINUX_SIGNING_KEY: pubHex,
    USINE_MANIFEST_FILE: nextManifestV1File,
  });
  assert.equal(nextChannelWithLinux.status, 0, nextChannelWithLinux.stderr);
  assert.ok(existsSync(join(storeDir, "desktop-next", "next.json")));
  assert.ok(existsSync(join(storeDir, "desktop-next", "install-linux.sh")));
  assert.match(
    readFileSync(join(storeDir, "desktop-next", "SHA256SUMS"), "utf8"),
    /install-linux\.sh/u,
  );

  const nextManifestV2File = join(scratch, "next-v2.json");
  const nextManifestV2Text =
    '{"schema":1,"channel":"next","release":{"version":"0.10.1-next.2.g1234567.1.1","targets":{"macos-arm64":{}}}}\n';
  writeFileSync(nextManifestV2File, nextManifestV2Text);

  const nextV2Env = {
    ...nextV1Env,
    USINE_VERSION: "0.10.1-next.2.g1234567.1.1",
    USINE_COMMIT_SHA: "b".repeat(40),
    USINE_RELEASE_TAG: "desktop-v0.10.1-next.2.g1234567.1.1",
    USINE_INCLUDE_LINUX: "false",
    USINE_LINUX_SIGNING_KEY: "",
    USINE_MANIFEST_FILE: nextManifestV2File,
  };
  const nextChannelWithoutLinux = runScript(
    publishGithubReleaseScript,
    ["--phase", "channel"],
    nextV2Env,
  );
  assert.equal(nextChannelWithoutLinux.status, 0, nextChannelWithoutLinux.stderr);
  assert.equal(
    readFileSync(join(storeDir, "desktop-next", "next.json"), "utf8"),
    nextManifestV2Text,
  );
  assert.ok(
    !existsSync(join(storeDir, "desktop-next", "install-linux.sh")),
    "stale install-linux.sh must be removed from existing desktop-next release when Linux is omitted",
  );
  assert.equal(
    readFileSync(join(storeDir, "desktop-next", "SHA256SUMS"), "utf8"),
    `${sha256Hex(nextManifestV2Text)}  next.json\n`,
  );

  // Re-add install-linux.sh on desktop-next so we can verify fail-closed error handling and inventory checks.
  const nextChannelRestoreLinux = runScript(publishGithubReleaseScript, ["--phase", "channel"], {
    ...nextV1Env,
    USINE_INCLUDE_LINUX: "true",
    USINE_LINUX_SIGNING_KEY: pubHex,
    USINE_MANIFEST_FILE: nextManifestV1File,
  });
  assert.equal(nextChannelRestoreLinux.status, 0, nextChannelRestoreLinux.stderr);
  assert.ok(existsSync(join(storeDir, "desktop-next", "install-linux.sh")));

  // Inspecting existing assets fails closed on gh API errors instead of skipping cleanup.
  const viewAssetsFail = runScript(publishGithubReleaseScript, ["--phase", "channel"], {
    ...nextV2Env,
    USINE_VERIFY_RETRY_SECONDS: "0",
    STUB_GH_FAIL_VIEW_ASSETS: "1",
  });
  assert.notEqual(viewAssetsFail.status, 0);
  assert.match(viewAssetsFail.stderr, /failed to inspect existing assets/u);

  // Deleting a stale asset fails closed on gh API errors instead of continuing.
  const deleteAssetFail = runScript(publishGithubReleaseScript, ["--phase", "channel"], {
    ...nextV2Env,
    USINE_VERIFY_RETRY_SECONDS: "0",
    STUB_GH_FAIL_DELETE_ASSET: "1",
  });
  assert.notEqual(deleteAssetFail.status, 0);
  assert.match(deleteAssetFail.stderr, /simulated delete-asset failure/u);

  // Post-publish verification fails closed if a stale extra asset lingers on the release.
  const staleExtraAsset = runScript(publishGithubReleaseScript, ["--phase", "channel"], {
    ...nextV2Env,
    USINE_VERIFY_RETRY_SECONDS: "0",
    STUB_GH_IGNORE_DELETE_ASSET: "1",
  });
  assert.notEqual(staleExtraAsset.status, 0);
  assert.match(staleExtraAsset.stderr, /asset inventory mismatch \(extra=\[install-linux\.sh\]/u);

  // Retrying desktop-v0.10.0 with Linux omitted removes stale managed desktop assets (install-linux.sh
  // and stale Linux archive) while leaving separately attached files (SBOM, provenance) untouched.
  const versionedRestoreLinux = runScript(publishGithubReleaseScript, ["--phase", "versioned"], {
    ...commonEnv,
    USINE_INCLUDE_LINUX: "true",
    USINE_LINUX_SIGNING_KEY: pubHex,
    USINE_ARTIFACTS_DIR: artifactsDir,
  });
  assert.equal(versionedRestoreLinux.status, 0, versionedRestoreLinux.stderr);
  assert.ok(existsSync(join(storeDir, "desktop-v0.10.0", "install-linux.sh")));

  const sbomContent = '{"spdxVersion":"SPDX-2.3","name":"usine-desktop-0.10.0"}\n';
  const provenanceContent = '{"_type":"https://in-toto.io/Statement/v1","subject":"usine"}\n';
  const sbomPath = join(storeDir, "desktop-v0.10.0", "sbom.spdx.json");
  const provenancePath = join(
    storeDir,
    "desktop-v0.10.0",
    "usine-0.10.0-macos-arm64.zip.intoto.jsonl",
  );
  const staleLinuxArchivePath = join(storeDir, "desktop-v0.10.0", "usine-0.10.0-linux-x64.tar.gz");
  writeFileSync(sbomPath, sbomContent);
  writeFileSync(provenancePath, provenanceContent);
  writeFileSync(staleLinuxArchivePath, "stale-linux-archive");

  const versionedDeleteLog = join(scratch, "versioned-delete-log.txt");
  writeFileSync(versionedDeleteLog, "");
  const versionedRetryWithAttachments = runScript(
    publishGithubReleaseScript,
    ["--phase", "versioned"],
    {
      ...commonEnv,
      USINE_INCLUDE_LINUX: "false",
      USINE_LINUX_SIGNING_KEY: "",
      USINE_ARTIFACTS_DIR: artifactsDir,
      STUB_GH_DELETE_LOG: versionedDeleteLog,
    },
  );
  assert.equal(versionedRetryWithAttachments.status, 0, versionedRetryWithAttachments.stderr);
  assert.ok(!existsSync(join(storeDir, "desktop-v0.10.0", "install-linux.sh")));
  assert.ok(!existsSync(staleLinuxArchivePath));
  assert.equal(readFileSync(sbomPath, "utf8"), sbomContent);
  assert.equal(readFileSync(provenancePath, "utf8"), provenanceContent);
  assert.deepEqual(readFileSync(versionedDeleteLog, "utf8").trim().split("\n").filter(Boolean), [
    "desktop-v0.10.0 install-linux.sh",
    "desktop-v0.10.0 usine-0.10.0-linux-x64.tar.gz",
  ]);
  assert.match(
    versionedRetryWithAttachments.stdout,
    /Preserving unmanaged release asset on desktop-v0\.10\.0: sbom\.spdx\.json/u,
  );
  assert.match(
    versionedRetryWithAttachments.stdout,
    /Preserving unmanaged release asset on desktop-v0\.10\.0: usine-0\.10\.0-macos-arm64\.zip\.intoto\.jsonl/u,
  );

  // Verification still fails closed on desktop-v0.10.0 if a stale managed installer lingers alongside sbom.spdx.json.
  writeFileSync(join(storeDir, "desktop-v0.10.0", "install-linux.sh"), "stale-installer");
  const versionedStaleWithSbom = runScript(publishGithubReleaseScript, ["--phase", "versioned"], {
    ...commonEnv,
    USINE_INCLUDE_LINUX: "false",
    USINE_LINUX_SIGNING_KEY: "",
    USINE_ARTIFACTS_DIR: artifactsDir,
    USINE_VERIFY_RETRY_SECONDS: "0",
    STUB_GH_IGNORE_DELETE_ASSET: "1",
  });
  assert.notEqual(versionedStaleWithSbom.status, 0);
  assert.match(
    versionedStaleWithSbom.stderr,
    /asset inventory mismatch \(extra=\[install-linux\.sh\] missing=\[none\]\)/u,
  );
  assert.equal(readFileSync(sbomPath, "utf8"), sbomContent);

  // Retrying desktop-next with a separate attachment preserves it while deleting stale install-linux.sh.
  const channelSbomPath = join(storeDir, "desktop-next", "sbom.spdx.json");
  writeFileSync(channelSbomPath, sbomContent);
  const channelDeleteLog = join(scratch, "channel-delete-log.txt");
  writeFileSync(channelDeleteLog, "");
  const channelRetryWithAttachment = runScript(publishGithubReleaseScript, ["--phase", "channel"], {
    ...nextV2Env,
    STUB_GH_DELETE_LOG: channelDeleteLog,
  });
  assert.equal(channelRetryWithAttachment.status, 0, channelRetryWithAttachment.stderr);
  assert.ok(!existsSync(join(storeDir, "desktop-next", "install-linux.sh")));
  assert.equal(readFileSync(channelSbomPath, "utf8"), sbomContent);
  assert.deepEqual(readFileSync(channelDeleteLog, "utf8").trim().split("\n").filter(Boolean), [
    "desktop-next install-linux.sh",
  ]);
});

test("release.yml preserves npm OIDC trusted publishing and wires desktop stable, next, and check", () => {
  const release = parse(readFileSync(join(rootDir, ".github/workflows/release.yml"), "utf8"));

  // Backwards-compatible manual dispatch defaults to next and supports check.
  const channelInput = release.on.workflow_dispatch.inputs.channel;
  assert.equal(channelInput.default, "next");
  assert.deepEqual(channelInput.options, ["next", "check"]);

  // Preserve npm OIDC trusted publishing permissions on release and next.
  assert.equal(release.jobs.release.permissions["id-token"], "write");
  assert.equal(release.jobs.next.permissions["id-token"], "write");
  assert.equal(
    release.jobs.release.outputs.published,
    "${{ steps.server-release.outputs.published }}",
  );
  assert.equal(
    release.jobs.release.outputs.server_version,
    "${{ steps.server-release.outputs.server_version }}",
  );
  assert.equal(
    release.jobs.next.outputs.server_version,
    "${{ steps.publish.outputs.server_version }}",
  );

  // Only a main push runs Changesets. Next needs an affirmative, read-only plan.
  assert.equal(release.jobs.changes.if, "github.event_name == 'push'");
  const ci = parse(readFileSync(join(rootDir, ".github/workflows/ci.yml"), "utf8"));
  assert.deepEqual(release.on.workflow_run, {
    workflows: [ci.name],
    types: ["completed"],
    branches: ["main"],
  });
  const plan = release.jobs["plan-next"];
  assert.deepEqual(plan.permissions ?? release.permissions, { contents: "read" });
  assert.match(plan.if, /github\.event\.workflow_run\.conclusion == 'success'/u);
  assert.match(plan.if, /github\.event\.workflow_run\.head_sha == github\.sha/u);
  assert.match(plan.if, /inputs\.channel == 'next'/u);
  assert.equal(release.jobs.next.needs, "plan-next");
  assert.equal(release.jobs.next.if, "needs.plan-next.outputs.publish == 'true'");
  assert.equal(release.jobs["desktop-next"].needs, "next");
  assert.equal(release.jobs["desktop-next"].if, "needs.next.outputs.server_version != ''");
  assert.equal(release.concurrency["cancel-in-progress"], false);
  assert.equal(release.concurrency.queue, "max");
  assert.match(release.concurrency.group, /desktop-next/u);

  // Reusable desktop workflow callers must grant every permission requested by
  // any job inside desktop-release.yml (GitHub validates caller permissions statically).
  const desktop = parse(
    readFileSync(join(rootDir, ".github/workflows/desktop-release.yml"), "utf8"),
  );
  const requiredContents = Object.values(desktop.jobs).some(
    (job) => job.permissions?.contents === "write",
  )
    ? "write"
    : "read";
  const publishChannel = desktop.jobs["publish-channel"].steps.find(({ run }) =>
    run?.includes("generate-manifest.mjs"),
  );
  assert.equal(publishChannel.env.USINE_API_CONTRACT, "${{ needs.plan.outputs.contract }}");
  assert.match(publishChannel.run, /--api-contract "\$USINE_API_CONTRACT"/u);
  for (const [jobName, expectedChannel] of [
    ["desktop-stable", "stable"],
    ["desktop-next", "next"],
    ["desktop-check", "check"],
  ]) {
    const caller = release.jobs[jobName];
    assert.ok(caller, `${jobName} exists`);
    assert.equal(caller.uses, "./.github/workflows/desktop-release.yml");
    assert.equal(caller.with.channel, expectedChannel);
    assert.equal(caller.with.commit_sha, "${{ github.sha }}");
    assert.deepEqual(caller.permissions, { contents: requiredContents, "id-token": "write" });
    assert.equal(caller.secrets, "inherit");
  }

  assert.equal(
    release.jobs["desktop-stable"].with.version,
    "${{ needs.release.outputs.server_version }}",
  );
  assert.equal(
    release.jobs["desktop-next"].with.version,
    "${{ needs.next.outputs.server_version }}",
  );
  assert.equal(
    release.jobs["desktop-check"].with.version,
    "${{ needs.desktop-check-version.outputs.version }}",
  );
});
