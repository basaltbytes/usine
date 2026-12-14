import { NodeHttpServer } from "@effect/platform-node";
import { Layer } from "effect";
import { mcpRoutes } from "../../src/mcp/http.ts";
import { OperatorToolCatalog } from "../../src/mcp/tools.ts";

export const testMcpRoutes = mcpRoutes([]).pipe(
  Layer.provide([OperatorToolCatalog.layer, NodeHttpServer.layerHttpServices]),
);
