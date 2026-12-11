import { expect, it } from "vitest";
import { createVersionHandshake } from "./version";

const versions =
  (release: string, major: number | null = null) =>
  () =>
    Promise.resolve({ release, api: "0.1.0", major, revision: null, minimumClientRevision: null });

it("is mismatched before v1 when the instance's release isn't the UI's", async () => {
  const handshake = createVersionHandshake("0.13.2");
  expect(handshake.current()).toEqual({ _tag: "Checking" });
  await handshake.check(versions("0.14.0"));
  expect(handshake.current()).toEqual({ _tag: "Mismatched", server: "0.14.0", client: "0.13.2" });
});

it("is compatible with an instance at the UI's release, or when the read fails", async () => {
  const same = createVersionHandshake("0.13.2");
  await same.check(versions("0.13.2"));
  expect(same.current()).toEqual({ _tag: "Compatible" });
  const unread = createVersionHandshake("0.13.2");
  await unread.check(() => Promise.reject(new Error("Startup is in progress.")));
  expect(unread.current()).toEqual({ _tag: "Compatible" });
});

it("tells its listeners, and stays mismatched once a request is refused for its version", async () => {
  const handshake = createVersionHandshake("0.13.2");
  let notified = 0;
  handshake.subscribe(() => {
    notified += 1;
  });
  await handshake.check(versions("0.13.2"));
  handshake.mismatch("0.14.0");
  await handshake.check(versions("0.13.2"));
  expect(handshake.current()).toEqual({ _tag: "Mismatched", server: "0.14.0", client: "0.13.2" });
  expect(notified).toBe(2);
});
