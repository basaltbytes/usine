import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { Effect } from "effect";
import { freePort } from "./port.mts";

test("test processes with the same Vitest worker number get different ports", async (t) => {
  const script = `
    import { Effect } from "effect";
    import { freePort } from ${JSON.stringify(new URL("./port.mts", import.meta.url).href)};
    console.log(await Effect.runPromise(freePort));
    process.stdin.resume();
  `;
  const ports = await Promise.all(
    Array.from({ length: 4 }, async () => {
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", "--input-type=module", "--eval", script],
        {
          cwd: import.meta.dirname,
          env: { ...process.env, VITEST_POOL_ID: "1" },
          stdio: ["pipe", "pipe", "inherit"],
        },
      );
      t.after(() => child.kill());
      const [data] = await once(child.stdout, "data");
      return Number(String(data));
    }),
  );
  assert.equal(new Set(ports).size, ports.length, `ports ${ports.join(", ")}`);
  // 32768 is the first ephemeral port on Linux, which any outgoing connection can take.
  assert(ports.every((port) => port > 0 && port < 32_768));
});

test("a port that another listener has is skipped", async (t) => {
  const port = await Effect.runPromise(freePort);
  const listener = createServer().listen(port + 1, "127.0.0.1");
  t.after(() => listener.close());
  await once(listener, "listening");
  assert.equal(await Effect.runPromise(freePort), port + 2);
});
