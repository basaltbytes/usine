import { vi } from "vitest";

/**
 * Answers each request for which `answer` returns a response, and sends the others to the mocked
 * API. Call `mockRestore` on the result when the test ends.
 */
export const interceptFetch = (
  answer: (path: string, method: string) => Promise<Response> | undefined,
) => {
  const send = globalThis.fetch;
  return vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request?.url ?? String(input), location.origin);
    const method = init?.method ?? request?.method ?? "GET";
    return answer(url.pathname, method) ?? send(input, init);
  });
};

/** Returns an answer for `interceptFetch` that the request waits for until `resolve` gives it. */
export const heldResponse = () => {
  let resolve = (_response: Response): void => {};
  const promise = new Promise<Response>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};
