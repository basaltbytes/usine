import { createServer } from "node:net";

/** Returns a port of 127.0.0.1 that no process listens on. */
export const freePort = () =>
  new Promise((done, failed) => {
    const listener = createServer();
    listener.once("error", failed);
    listener.listen(0, "127.0.0.1", () => {
      const { port } = listener.address();
      listener.close(() => done(port));
    });
  });
