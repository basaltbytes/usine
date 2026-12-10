import { memoryConfigurationLayer } from "@usine/config/memory";
import { ConfigParser } from "@usine/config/parser";
import { Layer } from "effect";
import { celWithStreams } from "./streams.ts";

export const configurationLayer = memoryConfigurationLayer.pipe(
  Layer.provide(ConfigParser.layer.pipe(Layer.provide(celWithStreams))),
);
