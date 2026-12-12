import { tanstackRouter } from "@tanstack/router-plugin/vite";
import tailwindcss from "@tailwindcss/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
import { compilerOptions } from "./react-compiler.ts";
import { precompress } from "./precompress.ts";
// Vite reads its configuration synchronously, before any Effect runtime exists.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { defineConfig } from "vite";

const { version: release } = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ version: Schema.NonEmptyString })),
)(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

export default defineConfig({
  define: { "import.meta.env.USINE_RELEASE": JSON.stringify(release) },
  optimizeDeps: {
    // Pre-bundle this local CommonJS package; Vite otherwise serves it unbundled in development.
    include: ["ansi-to-react-component"],
  },
  plugins: [
    tanstackRouter({
      target: "react",
      autoCodeSplitting: true,
      routesDirectory: "./src/routes",
      generatedRouteTree: "./src/route-tree.gen.ts",
    }),
    react(),
    babel({ presets: [reactCompilerPreset(compilerOptions)] }),
    tailwindcss(),
    {
      name: "usine-release",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "build.json",
          source: JSON.stringify({ version: release }),
        });
      },
      configureServer(server) {
        server.middlewares.use("/usine-client.json", (req, res) => {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ api: `http://${req.headers.host}` }));
        });
      },
    },
    precompress(),
  ],
  resolve: {
    alias: {
      "~": fileURLToPath(new URL("./src", import.meta.url)),
      "ansi-to-react-component": fileURLToPath(
        new URL("./src/components/ai-elements/ansi.cjs", import.meta.url),
      ),
    },
  },
  server: {
    proxy: { "/api": "http://127.0.0.1:7331" },
  },
});
