// @ts-check
import starlight from "@astrojs/starlight";
import { unified } from "@astrojs/markdown-remark";
import { defineConfig } from "astro/config";
import starlightLinksValidator from "starlight-links-validator";
import starlightLlmsTxt from "starlight-llms-txt";
import rehypePele from "./diagrams/rehype.mjs";
import { llmsOutput, pageSeparator } from "./llms/output.mjs";
import { redirects } from "./redirects.mjs";
import { guideGroups } from "./sidebar.mjs";

const site = "https://docs.usine.dev";

export default defineConfig({
  site,
  redirects,
  markdown: {
    processor: unified({ rehypePlugins: [rehypePele] }),
    syntaxHighlight: { type: "shiki", excludeLangs: ["mermaid"] },
  },
  integrations: [
    starlight({
      title: "usine",
      logo: {
        dark: "./src/assets/logo-dark.svg",
        light: "./src/assets/logo-light.svg",
      },
      description:
        "usine runs coding agents on GitHub issues and pull requests in the repositories you register.",
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/basaltbytes/usine" }],
      customCss: ["./src/styles/theme.css", "./src/styles/diagrams.css"],
      expressiveCode: {
        themes: ["catppuccin-mocha", "catppuccin-latte"],
        styleOverrides: {
          borderRadius: "8px",
          borderWidth: "1px",
          codeFontFamily: "var(--sl-font-mono)",
          codeFontSize: "0.84375rem",
          codeLineHeight: "1.6",
          codePaddingBlock: "0.875rem",
          codePaddingInline: "1.125rem",
          frames: {
            shadowColor: "transparent",
          },
        },
      },
      components: {
        Footer: "./src/components/footer.astro",
      },
      plugins: [starlightLinksValidator(), starlightLlmsTxt({ pageSeparator })],
      sidebar: [
        {
          label: "Get started",
          items: [
            { label: "Overview", slug: "get-started" },
            { label: "Quickstart", slug: "get-started/quickstart" },
            { label: "Concepts", slug: "get-started/concepts" },
            { label: "Plugins", slug: "get-started/plugins" },
          ],
        },
        {
          label: "Guides",
          items: [{ label: "Overview", slug: "guides/overview" }, ...guideGroups],
        },
        {
          label: "Deployment",
          items: [
            { label: "Overview", slug: "deployment" },
            { slug: "deployment/mac-mini-factory" },
            { slug: "deployment/tailscale" },
            { slug: "deployment/remote-factory" },
          ],
        },
        {
          label: "Reference",
          items: [
            { label: "CLI", slug: "reference/cli" },
            {
              label: "Configuration",
              items: [
                { label: "Settings", slug: "reference/configuration/settings" },
                { label: "Projects and registry", slug: "reference/configuration/projects" },
                { label: "Workers", slug: "reference/configuration/workers" },
                { label: "Loops", slug: "reference/configuration/loops" },
                { label: "Agents", slug: "reference/configuration/agents" },
                { label: "Model catalog", slug: "reference/configuration/models" },
                { label: "Plugins", slug: "reference/configuration/plugins" },
                { label: "Expressions", slug: "reference/configuration/expressions" },
                { label: "Configuration revisions", slug: "reference/configuration/config" },
                {
                  label: "Import and export format",
                  slug: "reference/configuration/import-export",
                },
              ],
            },
            {
              label: "Desktop plugins",
              items: [
                { label: "Manifest", slug: "reference/desktop-plugins/manifest" },
                { label: "Functions", slug: "reference/desktop-plugins/functions" },
                { label: "Nodes", slug: "reference/desktop-plugins/ui" },
              ],
            },
            { label: "Access", slug: "reference/access" },
            { label: "Operator HTTP API", slug: "reference/operator-api" },
          ],
        },
      ],
    }),
    llmsOutput(site),
  ],
});
