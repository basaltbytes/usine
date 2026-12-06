import developer from "../../quickstart/agents/developer.md?raw";
import loop from "../../quickstart/projects/main/loops/implement-issue.md?raw";
import settings from "../../quickstart/usine.yaml?raw";
import type { QuickstartRoute } from "./routes.ts";

/** Returns the bootstrap `agents/developer.md` with the harness and model of `route`. */
export const developerAgent = (route: QuickstartRoute): string =>
  developer
    .replace(/^harness: .*$/mu, `harness: ${route.harness}`)
    .replace(/^model: .*$/mu, `model: ${route.model}`);

/**
 * Returns the shell command that writes the local essential-mode bootstrap files
 * for `route` to `~/usine-instance`.
 */
export const bootstrapCommand = (route: QuickstartRoute): string =>
  [
    "mkdir -p ~/usine-instance/agents ~/usine-instance/projects/main/loops",
    "cd ~/usine-instance",
    "printf '.usine/\\n.env\\n' > .gitignore",
    "",
    "cat > usine.yaml <<'YAML'",
    settings.trimEnd(),
    "YAML",
    "",
    "cat > agents/developer.md <<'AGENT'",
    developerAgent(route).trimEnd(),
    "AGENT",
    "",
    "cat > projects/main/loops/implement-issue.md <<'LOOP'",
    loop.trimEnd(),
    "LOOP",
  ].join("\n");
