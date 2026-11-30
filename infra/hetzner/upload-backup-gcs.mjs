#!/usr/bin/env node
// Compresses a usine upgrade backup directory with zstd and uploads it to a
// private Google Cloud Storage bucket using a scoped service account key.
//
// Designed for USINE_UPGRADE_BACKUP_HOOK:
//   upload-backup-gcs.mjs <snapshot-dir> [previous-version] [target-version]
//
// Required environment variables:
//   USINE_BACKUP_GCS_BUCKET    Target GCS bucket name (e.g. my-usine-backups)
//   USINE_BACKUP_GCS_KEY_FILE  Path to the service account JSON key (or GOOGLE_APPLICATION_CREDENTIALS)
//
// Optional environment variables:
//   USINE_BACKUP_GCS_PREFIX    Object key prefix (default: hostname)
//   USINE_BACKUP_ZSTD_LEVEL    zstd compression level 1-19 (default: 3)
import { spawnSync } from "node:child_process";
import { createSign } from "node:crypto";
import {
  createReadStream,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const TOKEN_URI = "https://oauth2.googleapis.com/token";
const GCS_SCOPE = "https://www.googleapis.com/auth/devstorage.read_write";

const base64Url = (input) =>
  Buffer.from(input)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");

export const mintAccessToken = async (credentials, fetchImpl = fetch) => {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claimSet = base64Url(
    JSON.stringify({
      iss: credentials.client_email,
      scope: GCS_SCOPE,
      aud: credentials.token_uri ?? TOKEN_URI,
      exp: now + 3600,
      iat: now,
    }),
  );
  const unsigned = `${header}.${claimSet}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsigned);
  const signature = signer
    .sign(credentials.private_key, "base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
  const assertion = `${unsigned}.${signature}`;

  const response = await fetchImpl(credentials.token_uri ?? TOKEN_URI, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!response.ok) {
    throw new Error(`OAuth2 token exchange failed (${response.status}): ${await response.text()}`);
  }
  const data = await response.json();
  const accessToken = data?.access_token ? String(data.access_token) : "";
  if (accessToken.length === 0) {
    throw new Error("OAuth2 token response missing access_token");
  }
  return accessToken;
};

export const buildObjectName = ({ prefix, timestamp, previous, target, snapshot }) => {
  const clean = (value) => value.replace(/[^A-Za-z0-9._-]+/gu, "_");
  const versionPart =
    previous && target ? `${clean(previous)}-to-${clean(target)}` : clean(basename(snapshot));
  const safePrefix = prefix.replace(/^\/+|\/+$/gu, "");
  const filename = `${timestamp}-${versionPart}.tar.zst`;
  return safePrefix ? `${safePrefix}/${filename}` : filename;
};

export const uploadResumable = async ({
  bucket,
  objectName,
  filePath,
  accessToken,
  fetchImpl = fetch,
}) => {
  const size = statSync(filePath).size;
  const initUrl = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=resumable&name=${encodeURIComponent(objectName)}`;
  const initResponse = await fetchImpl(initUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json; charset=UTF-8",
      "x-upload-content-type": "application/zstd",
      "x-upload-content-length": String(size),
    },
    body: JSON.stringify({ name: objectName }),
  });
  if (!initResponse.ok) {
    throw new Error(
      `GCS resumable init failed (${initResponse.status}): ${await initResponse.text()}`,
    );
  }
  const sessionUri = initResponse.headers.get("location");
  if (!sessionUri) {
    throw new Error("GCS resumable init response missing Location header");
  }

  const uploadResponse = await fetchImpl(sessionUri, {
    method: "PUT",
    headers: {
      "content-type": "application/zstd",
      "content-length": String(size),
    },
    duplex: "half",
    body: createReadStream(filePath),
  });
  if (!uploadResponse.ok) {
    throw new Error(`GCS upload failed (${uploadResponse.status}): ${await uploadResponse.text()}`);
  }
  const metadata = await uploadResponse.json();
  return { size, metadata };
};

const compressSnapshot = (snapshotDir, archivePath, level) => {
  const result = spawnSync(
    "tar",
    ["--use-compress-program", `zstd -T0 -${level}`, "-cf", archivePath, "-C", snapshotDir, "."],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`tar/zstd failed (exit ${result.status}): ${result.stderr.trim()}`);
  }
};

const main = async () => {
  const [snapshotDir, previous = "", target = ""] = process.argv.slice(2);
  if (!snapshotDir) {
    console.error(
      "Usage: upload-backup-gcs.mjs <snapshot-dir> [previous-version] [target-version]",
    );
    process.exit(2);
  }
  const bucket = process.env.USINE_BACKUP_GCS_BUCKET;
  const keyFile =
    process.env.USINE_BACKUP_GCS_KEY_FILE ?? process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!bucket) {
    throw new Error("USINE_BACKUP_GCS_BUCKET must be set");
  }
  if (!keyFile) {
    throw new Error("USINE_BACKUP_GCS_KEY_FILE or GOOGLE_APPLICATION_CREDENTIALS must be set");
  }
  const level = process.env.USINE_BACKUP_ZSTD_LEVEL ?? "3";
  if (!/^(?:[1-9]|1[0-9])$/u.test(level)) {
    throw new Error(`USINE_BACKUP_ZSTD_LEVEL must be 1-19 (got ${level})`);
  }

  const credentials = JSON.parse(readFileSync(keyFile, "utf8"));
  const prefix = process.env.USINE_BACKUP_GCS_PREFIX ?? hostname();
  const timestamp = new Date().toISOString().replace(/[:.]/gu, "").replace(/Z$/u, "Z");
  const objectName = buildObjectName({
    prefix,
    timestamp,
    previous,
    target,
    snapshot: snapshotDir,
  });

  const workDir = mkdtempSync(join(tmpdir(), "usine-backup-upload-"));
  try {
    const archivePath = join(workDir, "backup.tar.zst");
    compressSnapshot(snapshotDir, archivePath, level);
    const accessToken = await mintAccessToken(credentials);
    const { size } = await uploadResumable({
      bucket,
      objectName,
      filePath: archivePath,
      accessToken,
    });
    console.log(`backup-gcs status=complete bucket=${bucket} object=${objectName} bytes=${size}`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
};

if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main().catch((error) => {
    console.error(
      `backup-gcs status=failed reason=${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
