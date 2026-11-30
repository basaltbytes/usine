import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildObjectName, mintAccessToken, uploadResumable } from "../upload-backup-gcs.mjs";

test("buildObjectName formats prefix, timestamp, and upgrade versions safely", () => {
  assert.equal(
    buildObjectName({
      prefix: "/usine-prod/",
      timestamp: "20261128T200000Z",
      previous: "1.2.3",
      target: "1.2.4",
      snapshot: "/var/backups/backup.abcd1234",
    }),
    "usine-prod/20261128T200000Z-1.2.3-to-1.2.4.tar.zst.age",
  );
  assert.equal(
    buildObjectName({
      prefix: "",
      timestamp: "20261128T200000Z",
      previous: "",
      target: "",
      snapshot: "/var/backups/backup.abcd1234",
    }),
    "20261128T200000Z-backup.abcd1234.tar.zst.age",
  );
});

test("mintAccessToken signs an RS256 JWT assertion and exchanges it for a token", async () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const calls = [];
  const token = await mintAccessToken(
    {
      client_email: "backup@example-project.iam.gserviceaccount.com",
      private_key: privateKey,
      token_uri: "https://oauth2.example/token",
    },
    async (url, init) => {
      calls.push({ url, body: init.body.toString() });
      return new Response(JSON.stringify({ access_token: "ya29.test-token" }), { status: 200 });
    },
  );
  assert.equal(token, "ya29.test-token");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://oauth2.example/token");
  assert.match(calls[0].body, /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer/u);
  const assertion = new URLSearchParams(calls[0].body).get("assertion");
  assert.equal(assertion.split(".").length, 3);
});

test("uploadResumable enforces ifGenerationMatch=0, uploads chunks with 308, and retries 503", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "usine-gcs-upload-test-"));
  try {
    const archive = join(scratch, "backup.tar.zst.age");
    const payload = Buffer.from("0123456789abcdefghij");
    writeFileSync(archive, payload);
    const calls = [];
    const received = [];
    let failedOnce = false;
    const result = await uploadResumable({
      bucket: "example-usine-backups",
      objectName: "prod/test.tar.zst.age",
      filePath: archive,
      accessToken: "ya29.test-token",
      chunkBytes: 8,
      sleepImpl: async () => {},
      fetchImpl: async (url, init) => {
        calls.push({ url, method: init.method, headers: init.headers });
        if (init.method === "POST") {
          return new Response("", {
            status: 200,
            headers: { location: "https://storage.example/upload/session-123" },
          });
        }
        const range = init.headers["content-range"];
        if (range === "bytes 8-15/20" && !failedOnce) {
          failedOnce = true;
          return new Response("backend unavailable", { status: 503 });
        }
        received.push(Buffer.from(init.body));
        if (range.startsWith("bytes 16-19/20")) {
          return new Response(JSON.stringify({ name: "prod/test.tar.zst.age", size: "20" }), {
            status: 200,
          });
        }
        const end = range.match(/bytes \d+-(\d+)\/20/u)?.[1];
        return new Response("", { status: 308, headers: { range: `bytes=0-${end}` } });
      },
    });
    assert.equal(result.size, 20);
    assert.equal(Buffer.concat(received).toString("utf8"), payload.toString("utf8"));
    assert.equal(calls[0].method, "POST");
    assert.match(
      calls[0].url,
      /\/b\/example-usine-backups\/o\?uploadType=resumable&ifGenerationMatch=0/u,
    );
    assert.equal(calls.length, 5);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
