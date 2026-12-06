import gitignore from "../../../../examples/essential/.gitignore?raw";
import developer from "../../../../examples/essential/agents/developer.md?raw";
import loop from "../../../../examples/essential/projects/main/loops/implement-issue.md?raw";
import settings from "../../../../examples/essential/usine.yaml?raw";
import type { QuickstartRoute } from "./routes.ts";

/** `.gitignore` for the essential local example instance. */
export const essentialGitignore: string = gitignore;

/** `usine.yaml` for the essential local example instance. */
export const essentialUsineYaml: string = settings;

/** `projects/main/loops/implement-issue.md` for the essential local example instance. */
export const essentialImplementLoop: string = loop;

/** Returns `agents/developer.md` with the harness and model of `route`. */
export const developerAgent = (route: QuickstartRoute): string =>
  developer
    .replace(/^harness: .*$/mu, `harness: ${route.harness}`)
    .replace(/^model: .*$/mu, `model: ${route.model}`);
