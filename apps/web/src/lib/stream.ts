import { ChangeNotice } from "@usine/api/changes";
import { VersionMismatch } from "@usine/api/errors";
import { ApiVersionHeader } from "@usine/api/versions";
import { Option, Schema } from "effect";
import { Sse } from "effect/encoding";
import { apiUrls } from "./api";
import { clientConfig, clientFetch } from "./client";
import { versionHandshake, webRelease } from "./version";

export interface ChangeStream {
  readonly connect: (on: {
    readonly notice: (notice: ChangeNotice) => void;
    readonly state: (state: "connected" | "disconnected") => void;
  }) => () => void;
}
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(ChangeNotice));
const decodeMismatch = Schema.decodeUnknownOption(VersionMismatch);

export const changeStream: ChangeStream = {
  connect(on) {
    let stopped = false;
    let lastId = "";
    let delay = 1000;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let current: AbortController | undefined;
    const read = async () => {
      const controller = new AbortController();
      current = controller;
      const silence = () => setTimeout(() => controller.abort(), 45000);
      let timer = silence();
      try {
        const headers =
          lastId === ""
            ? { [ApiVersionHeader]: webRelease }
            : { [ApiVersionHeader]: webRelease, "Last-Event-ID": lastId };
        const response = await clientFetch(apiUrls().operator.changes(), {
          signal: controller.signal,
          headers,
        });
        if (stopped) return;
        if (response.status === 401) {
          stopped = true;
          clientConfig().onUnauthorized();
          return;
        }
        if (response.status === VersionMismatch.status) {
          const refusal = decodeMismatch(await response.json());
          if (Option.isNone(refusal)) return;
          stopped = true;
          versionHandshake.mismatch(refusal.value.data.server);
          return;
        }
        if (!response.ok || response.body === null) return;
        on.state("connected");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const parser = Sse.makeParser((frame) => {
          if (frame._tag !== "Event") return;
          delay = 1000;
          if (frame.event === "change") {
            const notice = decode(frame.data);
            if (notice._tag === "None") {
              controller.abort();
              return;
            }
            on.notice(notice.value);
          }
          if (frame.id !== undefined) lastId = frame.id;
        });
        while (!controller.signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done || controller.signal.aborted) break;
          clearTimeout(timer);
          timer = silence();
          if (parser.feed(decoder.decode(chunk.value, { stream: true })) !== undefined) break;
        }
      } catch {
        // A failed fetch, a broken stream and the silence deadline all resume at the last frame.
      } finally {
        clearTimeout(timer);
        controller.abort();
        if (!stopped) {
          on.state("disconnected");
          retry = setTimeout(() => void read(), delay);
          delay = Math.min(delay * 2, 30000);
        }
      }
    };
    void read();
    return () => {
      stopped = true;
      clearTimeout(retry);
      current?.abort();
    };
  },
};
