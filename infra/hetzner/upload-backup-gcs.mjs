#!/usr/bin/env node
// Compresses and encrypts a usine upgrade backup directory with zstd + age and
// uploads it to a private Google Cloud Storage bucket using a write-only
// service account key (`roles/storage.objectCreator`).
//
// Designed for USINE_UPGRADE_BACKUP_HOOK:
//   upload-backup-gcs.mjs <snapshot-dir> [previous-version] [target-version]
//
// Required environment variables:
//   USINE_BACKUP_GCS_BUCKET    Target GCS bucket name (e.g. my-usine-backups)
//   USINE_BACKUP_GCS_KEY_FILE  Path to the service account JSON key (or GOOGLE_APPLICATION_CREDENTIALS)
//   USINE_BACKUP_AGE_RECIPIENT age public key (e.g. age1...) used for client-side encryption
//
// Optional environment variables:
//   USINE_BACKUP_GCS_PREFIX    Object key prefix (default: hostname)
//   USINE_BACKUP_ZSTD_LEVEL    zstd compression level 1-19 (default: 3)
import { spawnSync } from "node:child_process";
import { createSign } from "node:crypto";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const TOKEN_URI = "https://oauth2.googleapis.com/token";
const GCS_SCOPE = "https://www.googleapis.com/auth/devstorage.read_write";
// GCS resumable uploads require chunk sizes to be multiples of 256 KiB.
const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_CHUNK_ATTEMPTS = 3;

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
  const filename = `${timestamp}-${versionPart}.tar.zst.age`;
  return safePrefix ? `${safePrefix}/${filename}` : filename;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const uploadResumable = async ({
  bucket,
  objectName,
  filePath,
  accessToken,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  fetchImpl = fetch,
  sleepImpl = sleep,
}) => {
  const size = statSync(filePath).size;
  if (size <= 0) {
    throw new Error(`Archive is empty: ${filePath}`);
  }
  const initUrl = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=resumable&ifGenerationMatch=0&name=${encodeURIComponent(objectName)}`;
  const initResponse = await fetchImpl(initUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json; charset=UTF-8",
      "x-upload-content-type": "application/octet-stream",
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

  const fd = openSync(filePath, "r");
  try {
    let offset = 0;
    let metadata = null;
    while (offset < size) {
      const length = Math.min(chunkBytes, size - offset);
      const buffer = Buffer.allocUnsafe(length);
      const bytesRead = readSync(fd, buffer, 0, length, offset);
      if (bytesRead !== length) {
        throw new Error(`Short read from ${filePath}: expected ${length}, got ${bytesRead}`);
      }
      const end = offset + length - 1;
      const rangeHeader = `bytes ${offset}-${end}/${size}`;

      let uploaded = false;
      let lastError = null;
      for (let attempt = 1; attempt <= MAX_CHUNK_ATTEMPTS; attempt++) {
        try {
          const response = await fetchImpl(sessionUri, {
            method: "PUT",
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(length),
              "content-range": rangeHeader,
            },
            body: buffer,
          });
          if (response.status === 308) {
            const range = response.headers.get("range");
            const committedEnd = range ? Number(range.split("-")[1]) : end;
            offset = Number.isFinite(committedEnd) ? committedEnd + 1 : offset + length;
            uploaded = true;
            break;
          }
          if (response.status === 200 || response.status === 201) {
            metadata = await response.json();
            offset = size;
            uploaded = true;
            break;
          }
          const body = await response.text();
          if ((response.status === 429 || response.status >= 500) && attempt < MAX_CHUNK_ATTEMPTS) {
            lastError = new Error(
              `GCS chunk upload transient failure (${response.status}): ${body}`,
            );
            await sleepImpl(500 * attempt);
            continue;
          }
          throw new Error(`GCS chunk upload failed (${response.status}): ${body}`);
        } catch (error) {
          if (
            attempt < MAX_CHUNK_ATTEMPTS &&
            !(error instanceof Error && error.message.startsWith("GCS chunk upload failed"))
          ) {
            lastError = error;
            await sleepImpl(500 * attempt);
            continue;
          }
          throw error;
        }
      }
      if (!uploaded) {
        throw lastError ?? new Error(`GCS chunk upload failed for ${rangeHeader}`);
      }
    }
    return { size, metadata };
  } finally {
    closeSync(fd);
  }
};

const compressAndEncryptSnapshot = (snapshotDir, archivePath, level, recipient) => {
  const result = spawnSync(
    "bash",
    [
      "-e",
      "-o",
      "pipefail",
      "-c",
      'tar -C "$1" -cf - . | zstd -T0 "-$2" | age -r "$3" -o "$4"',
      "_",
      snapshotDir,
      String(level),
      recipient,
      archivePath,
    ],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`tar/zstd/age failed (exit ${result.status}): ${result.stderr.trim()}`);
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
  const recipient = process.env.USINE_BACKUP_AGE_RECIPIENT;
  if (!bucket) {
    throw new Error("USINE_BACKUP_GCS_BUCKET must be set");
  }
  if (!keyFile) {
    throw new Error("USINE_BACKUP_GCS_KEY_FILE or GOOGLE_APPLICATION_CREDENTIALS must be set");
  }
  if (!recipient || !recipient.startsWith("age1")) {
    throw new Error("USINE_BACKUP_AGE_RECIPIENT must be set to an age public key (age1...)");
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
  const cleanup = () => rmSync(workDir, { recursive: true, force: true });
  const onSignal = (signal) => {
    cleanup();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  try {
    const archivePath = join(workDir, "backup.tar.zst.age");
    compressAndEncryptSnapshot(snapshotDir, archivePath, level, recipient);
    const accessToken = await mintAccessToken(credentials);
    const { size } = await uploadResumable({
      bucket,
      objectName,
      filePath: archivePath,
      accessToken,
    });
    console.log(`backup-gcs status=complete bucket=${bucket} object=${objectName} bytes=${size}`);
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    cleanup();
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
