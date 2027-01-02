import { needStream } from "@usine/core/factory-event";
import { allowed } from "@usine/core/can";
import { ConfigurationEntityView } from "@usine/api/configuration";
import { ConfigurationRevisionNumber } from "@usine/core/configuration";
import { entityQuery } from "~/features/configuration/queries";
import { entityKey } from "~/features/configuration/lib/entities";
import { accessOf, adminGrants } from "~/lib/testing/access";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { configurationQuery } from "~/lib/configuration/queries";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { InstanceScope, PermissionGrant } from "@usine/core/access";
import { AccessContext } from "~/lib/permissions";
import { ProjectDetail } from "~/features/configuration/components/projects/detail";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { assert, describe, it } from "vitest";
import { AgentDetail, AgentsList } from "~/features/configuration/components/agents";
import { LoopsList } from "~/features/configuration/components/loops/list";
import { LoopDetail } from "~/features/configuration/components/loops/detail";
import { usePauseLoop } from "~/features/configuration/queries";
import { RepositoriesTable } from "~/features/configuration/components/repositories/list";
import { RepositoryDetail } from "~/features/configuration/components/repositories/detail";
import { SettingsPage } from "~/features/configuration/settings.page";
import { SettingsFields } from "~/features/configuration/components/forms/settings";
import { WorkersList } from "~/features/configuration/components/workers/list";
import { WorkerDetail } from "~/features/configuration/components/workers/detail";
import { ConfigurationView, SettingsView } from "@usine/api/configuration";
import { Schema } from "effect";
import {
  configurationFixture,
  capabilitiesFixture,
  configurationJson,
} from "~/lib/configuration/fixture";

/** The permissions of a member who reads the instance and edits nothing. */
const reader = [PermissionGrant.make({ permission: "read", scope: InstanceScope.make() })];

const render = async (
  page: () => ReactNode,
  permissions: ReadonlyArray<PermissionGrant> = adminGrants,
): Promise<string> => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  queryClient.setQueryData(configurationQuery().queryKey, configurationFixture());
  // An admin's reads of the entities that these pages edit allow replacing them.
  if (permissions === adminGrants)
    for (const key of [entityKey("agent", "developer"), entityKey("settings", "instance")])
      queryClient.setQueryData(
        entityQuery(key).queryKey,
        ConfigurationEntityView.make({
          key,
          value: {},
          text: "",
          number: ConfigurationRevisionNumber.make(1),
          can: { replaceConfigurationEntity: allowed, deleteConfigurationEntity: allowed },
        }),
      );
  const router = createRouter({
    routeTree: createRootRoute({
      component: page,
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  return renderToStaticMarkup(
    <AccessContext.Provider value={accessOf(permissions)}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </AccessContext.Provider>,
  );
};

/** Returns the fixture's project `usine`. */
const usine = () => {
  const project = configurationFixture().projects.find(({ id }) => id === "usine");
  if (project === undefined) throw new Error("The fixture has no project usine");
  return project;
};

const text = (markup: string): string =>
  markup
    .replace(/<[^>]+>/gu, " ")
    .replace(/&quot;/gu, '"')
    .replace(/&#x27;/gu, "'")
    .replace(/&gt;/gu, ">")
    .replace(/&amp;/gu, "&")
    .replace(/\s+/gu, " ");

type WithPauseProps = Readonly<{
  readonly children: (pause: ReturnType<typeof usePauseLoop>) => ReactNode;
}>;

const WithPause = ({ children }: WithPauseProps) => children(usePauseLoop());

describe("Loops page", () => {
  it("lists the files that did not load first, then each Loop with its trigger and state", async () => {
    const markup = await render(() => (
      <WithPause>
        {(pause) => (
          <LoopsList configuration={configurationFixture()} project={usine()} pause={pause} />
        )}
      </WithPause>
    ));
    const page = text(markup);
    assert.isBelow(page.indexOf("ghost"), page.indexOf("start-dev"));
    assert.include(page, 'Unknown agent "ghost": agents/ghost.md is missing or invalid');
    assert.include(page, "Not loaded");
    assert.include(page, 'item.labels.nodes.exists(label, label.name == "ready")');
    assert.include(page, "label: ready-for-review · without: ready-to-merge · !item.isDraft");
    assert.include(markup, 'href="/projects/usine/loops/start-dev"');
    assert.include(page, "Paused");
    assert.include(page, "Resume");
  });

  it("offers no Pause or Resume while operator actions are unavailable", async () => {
    const markup = await render(() => (
      <LoopsList configuration={configurationFixture()} project={usine()} pause={null} />
    ));
    assert.deepStrictEqual(
      [...markup.matchAll(/<button[^>]*>(.*?)<\/button>/gu)].map(([, label]) =>
        text(label ?? "").trim(),
      ),
      ["Flow", "List", "New loop"],
    );
  });

  it("shows a Loop's trigger and selector verbatim, its facts, and its prompt with marked expressions", async () => {
    const markup = await render(() => (
      <WithPause>
        {(pause) => (
          <LoopDetail
            project="usine"
            name="start-dev"
            configuration={configurationFixture()}
            pause={pause}
          />
        )}
      </WithPause>
    ));
    const page = text(markup);
    assert.include(page, "loops/start-dev.md");
    assert.include(
      page,
      'if: item.labels.nodes.exists(label, label.name == "ready") && item.assignees.totalCount == 0',
    );
    assert.include(page, "No selector: every registered repository");
    assert.include(
      page,
      "Trigger uses an undeclared label: urgent. usine creates only declared labels; declare one in the Flow view.",
    );
    assert.include(markup, 'href="/configuration/agents/developer"');
    assert.include(page, "Codex · gpt-5.6-sol · High");
    assert.include(markup, 'href="/configuration/settings/repositories/basaltbytes/site"');
    assert.include(page, "Required");
    assert.include(page, "3 runs per item before a reset");
    assert.include(page, "Write: push and merge");
    assert.include(page, "0; ties use lane order");
    assert.include(page, "implement");
    assert.include(page, "4 outlined expressions filled in from each item");
    assert.strictEqual(markup.match(/<mark/gu)?.length, 4);
    assert.include(markup, "<strong>");
    assert.include(markup, "<code>pnpm test</code>");
    assert.include(page, "Pause");
  });

  // The page called a correct loop invalid, and asked to fix its file and reload.
  it("titles a loop whose plugin isn't loaded as such, and asks for no fix of its file", async () => {
    const configuration = Schema.decodeUnknownSync(ConfigurationView)({
      ...configurationJson,
      quarantinedLoops: configurationJson.quarantinedLoops.map((loop) => ({
        ...loop,
        error: {
          _tag: "ConfigFileError",
          file: loop.file,
          stage: "plugin",
          message: "The plugin of sentry.issue isn't loaded.",
        },
      })),
    });
    const page = text(
      await render(() => (
        <LoopDetail project="usine" name="ghost" configuration={configuration} pause={null} />
      )),
    );
    assert.include(page, "Plugin not loaded The plugin of sentry.issue isn't loaded.");
    assert.notInclude(page, "Invalid file name or field value");
    assert.notInclude(page, "reload the configuration");
  });

  it("shows a selector as the file states it", async () => {
    const markup = await render(() => (
      <LoopDetail
        project="usine"
        name="review-pr"
        configuration={configurationFixture()}
        pause={null}
      />
    ));
    const page = text(markup);
    assert.include(page, "tags: engine");
    assert.include(page, "label: ready-for-review");
    assert.include(page, "without: ready-to-merge");
    assert.isBelow(page.indexOf("without: ready-to-merge"), page.indexOf("if: !item.isDraft"));
    assert.include(page, "Read: review and comment, no push");
    assert.include(page, "2 higher values go first; ties use lane order");
    assert.include(page, "Same text for every run");
    for (const label of ["ready-to-merge", "agent-review-findings", "review-pased", "passed"]) {
      assert.include(markup, `<code class="font-mono text-xs">${label}</code>`);
    }
    assert.include(page, "When the run succeeds with an outcome:");
    assert.include(page, "You posted a review with at least one blocking finding.");
    assert.include(page, "Not declared: review-pased");
  });
});

/** The fixture, with the workers that the loop `start-dev` and its agent `developer` name. */
const targeted = (
  loop: ReadonlyArray<string> | null,
  agent: ReadonlyArray<string> | null,
  workers: ReadonlyArray<unknown> = configurationJson.workers,
) =>
  Schema.decodeUnknownSync(ConfigurationView)({
    ...configurationJson,
    workers,
    loops: configurationJson.loops.map((entry) =>
      entry.name === "start-dev" ? { ...entry, workers: loop } : entry,
    ),
    agents: configurationJson.agents.map((entry) =>
      entry.name === "developer" ? { ...entry, workers: agent } : entry,
    ),
  });

describe("Worker targets", () => {
  const loopPage = async (configuration: ConfigurationView) =>
    text(
      await render(
        () => (
          <LoopDetail project="usine" name="start-dev" configuration={configuration} pause={null} />
        ),
        reader,
      ),
    );

  it("shows the workers that a loop and its agent both allow, and that the agent restricts them", async () => {
    const note = "Restricted by the agent developer";
    assert.include(await loopPage(targeted(null, ["eu-1", "eu-2"])), `Workers eu-1 eu-2 ${note}`);
    assert.include(
      await loopPage(targeted(["local", "eu-2"], ["eu-1", "eu-2"])),
      `Workers eu-2 ${note}`,
    );
    const own = await loopPage(targeted(["local"], null));
    assert.include(own, "Workers local ");
    assert.notInclude(own, note);
    assert.include(await loopPage(targeted(null, null)), "Workers Any worker ");
  });

  it("says that a loop can restrict an agent that names no worker", async () => {
    const agentPage = async (configuration: ConfigurationView) =>
      text(
        await render(() => <AgentDetail name="developer" configuration={configuration} />, reader),
      );
    assert.include(
      await agentPage(targeted(["local"], null)),
      "Workers Any worker that the loop allows",
    );
    assert.include(await agentPage(targeted(null, ["eu-1"])), "Workers eu-1 ");
  });

  it("shows no workers to a reader who gets none, whose lists the server empties", async () => {
    const redacted = targeted(null, null, []);
    assert.notInclude(await loopPage(redacted), "Workers");
    assert.notInclude(
      text(await render(() => <AgentDetail name="developer" configuration={redacted} />, reader)),
      "Workers",
    );
  });
});

describe("Agents page", () => {
  it("lists the roster with each brain and the Loops that name it", async () => {
    const markup = await render(() => <AgentsList configuration={configurationFixture()} />);
    const page = text(markup);
    assert.include(page, "Codex");
    // The brain names its harness by its mark, then its label.
    const name = markup.indexOf('data-slot="harness-name"');
    assert.isAtLeast(name, 0);
    const label = markup.indexOf("Codex</span>", name);
    assert.isAtLeast(label, 0);
    const harness = markup.slice(name, label);
    assert.include(harness, 'data-slot="brand-mark"');
    assert.include(harness, "<svg");
    assert.include(page, "gpt-5.6-sol");
    assert.include(page, "Flow sequence in block collection");
    assert.include(markup, 'href="/configuration/agents/reviewer"');
  });

  // Catches another option of a brain that the Effort column shows as an effort.
  it("lists the effort in its column, and the other options with the model", async () => {
    const configuration = Schema.decodeUnknownSync(ConfigurationView)({
      ...configurationJson,
      agents: configurationJson.agents.map((agent) => ({
        ...agent,
        options: [
          { id: "tier", label: "tier", value: "flex", valueLabel: "flex" },
          ...agent.options,
        ],
      })),
    });
    const page = text(await render(() => <AgentsList configuration={configuration} />));
    assert.include(page, "gpt-5.6-sol · flex High ");
  });

  it("shows an Agent's brain, persona, and the Loops that name it to a member who can't edit", async () => {
    const markup = await render(
      () => <AgentDetail name="developer" configuration={configurationFixture()} />,
      reader,
    );
    assert.include(markup, "gpt-5.6-sol");
    assert.include(markup, "<li>Keep changes small.</li>");
    assert.include(markup, 'href="/projects/usine/loops/start-dev"');
  });

  it("leaves an Agent's brain and persona to the form for an instance admin", async () => {
    const markup = await render(() => (
      <AgentDetail name="developer" configuration={configurationFixture()} />
    ));
    assert.notInclude(markup, "gpt-5.6-sol");
    assert.notInclude(markup, "<li>Keep changes small.</li>");
    assert.include(markup, 'href="/projects/usine/loops/start-dev"');
  });

  it("shows why an Agent file did not load", async () => {
    const page = text(
      await render(() => <AgentDetail name="broken" configuration={configurationFixture()} />),
    );
    assert.include(page, "Frontmatter is not valid YAML");
    assert.include(page, "Loops that use this agent are not loaded.");
  });
});

describe("Workers page", () => {
  it("lists each Worker with its slots in use and last preflight, then removed Workers", async () => {
    const page = text(await render(() => <WorkersList configuration={configurationFixture()} />));
    assert.include(page, "1 of 2");
    assert.include(page, "usine@eu-1");
    assert.include(page, "Failed");
    assert.include(page, "Not checked");
    assert.include(page, "Degraded");
    assert.include(page, "spare removed by a reload, 1 attempt still running");
  });

  it("places a provisioned Worker by its machines, with a paused creation and deferred harness checks", async () => {
    const page = text(await render(() => <WorkersList configuration={configurationFixture()} />));
    assert.include(page, "hetzner cx33 in nbg1, one machine per attempt");
    assert.include(page, "boat default, one machine per attempt");
    assert.include(page, "boxd 2x8 fra, one machine per attempt");
    assert.include(page, "Machine creation failed: quota reached. Next try at ");
    assert.match(page, /boat-pool .* Deferred 20 Oct/u);
  });

  it("shows a Hetzner Worker's provisioner by variable names only, and where its harnesses are checked", async () => {
    const page = text(
      await render(() => <WorkerDetail name="hz-pool" configuration={configurationFixture()} />),
    );
    for (const fact of [
      "Max attempts 3 at the same time, one machine each",
      "Provider Hetzner",
      "Server type cx33",
      "Location nbg1",
      "Image usine-worker-2026-10-24",
      "Network usine-private",
      "Firewall None",
      "SSH key usine-orchestrator",
      "SSH user usine",
      "Labels team=platform",
      "API token Read from HCLOUD_TOKEN",
      "API keys Not set",
      "Provider, gateway, and credentials",
      "after the configured check interval",
      "Deferred",
      "Checked on the first machine, then every 86400 seconds when a machine is created.",
    ]) {
      assert.include(page, fact);
    }
    assert.notInclude(page, "Port");
    assert.strictEqual(page.split("Destination").length, 2, "only the Gateway has a destination");
  });

  it("shows a boxd Worker's region, snapshot, size, and isolation", async () => {
    const page = text(
      await render(() => <WorkerDetail name="boxd-pool" configuration={configurationFixture()} />),
    );
    for (const fact of [
      "Provider boxd",
      "Region fra",
      "Snapshot usine-attempt",
      "Size 2x8",
      "Isolation Isolated",
      "Managed sign-ins Disabled",
      "API token Read from BOXD_API_KEY",
    ])
      assert.include(page, fact);

    const configuration = Schema.decodeUnknownSync(ConfigurationView)({
      ...configurationJson,
      workers: configurationJson.workers.map((worker) =>
        worker.provisioner?._tag === "boxd"
          ? {
              ...worker,
              provisioner: {
                ...worker.provisioner,
                region: null,
                size: null,
                isolated: false,
                managedSignIns: true,
              },
            }
          : worker,
      ),
    });
    const unset = text(
      await render(() => <WorkerDetail name="boxd-pool" configuration={configuration} />),
    );
    for (const fact of [
      "Region Endpoint default",
      "Size Snapshot default",
      "Isolation Snapshot default",
      "Managed sign-ins Enabled",
    ])
      assert.include(unset, fact);
  });

  it("marks a paused Worker on its page and in the list, and says how to resume it", async () => {
    const configuration = Schema.decodeUnknownSync(ConfigurationView)({
      ...configurationJson,
      workers: configurationJson.workers.map((worker) =>
        worker.name === "local" ? { ...worker, paused: true } : worker,
      ),
    });
    const detail = text(
      await render(() => <WorkerDetail name="local" configuration={configuration} />),
    );
    assert.include(detail, "Paused");
    assert.include(detail, "Running attempts finish; no new attempts start.");
    assert.include(detail, "Uncheck Paused in Instance > Workers to resume.");
    const list = text(await render(() => <WorkersList configuration={configuration} />));
    assert.strictEqual(list.split("Paused").length, 2, "only local");
    const unpaused = text(
      await render(() => <WorkerDetail name="local" configuration={configurationFixture()} />),
    );
    assert.notInclude(unpaused, "Paused");
  });

  it("shows the container limits from usine.yaml, then the ones the last preflight derived", async () => {
    const configuration = configurationFixture();
    const before = text(
      await render(() => <WorkerDetail name="eu-1" configuration={configuration} />),
    );
    assert.include(
      before,
      "Limits 3584 MiB Derived from the machine at preflight: CPUs and processes",
    );

    const checked = Schema.decodeUnknownSync(ConfigurationView)({
      ...configurationJson,
      workers: configurationJson.workers.map((worker) =>
        worker.name === "eu-1"
          ? {
              ...worker,
              prerequisites: { _tag: "Passed", checkedAt: "2026-10-20T08:00:00.000Z" },
              containerLimits: { cpus: 1.16, memoryMib: 3584, pids: 20325 },
            }
          : worker,
      ),
    });
    const after = text(await render(() => <WorkerDetail name="eu-1" configuration={checked} />));
    assert.include(
      after,
      "Limits 1.16 CPUs, 3584 MiB, 20325 processes Derived from the machine at the last preflight: CPUs and processes",
    );
  });

  it("shows the digest of the image that a Worker's attempts start from", async () => {
    const digest = `sha256:${"4b".repeat(32)}`;
    const checked = Schema.decodeUnknownSync(ConfigurationView)({
      ...configurationJson,
      workers: configurationJson.workers.map((worker) =>
        worker.name === "eu-1" ? { ...worker, imageDigest: digest } : worker,
      ),
    });
    assert.include(
      text(await render(() => <WorkerDetail name="eu-1" configuration={checked} />)),
      `Image digest ${digest}`,
    );
  });

  it("lists the findings of a Worker's last machine preflight, and nothing without any", async () => {
    const finding =
      "The SSH user can't read the kernel journal or ring buffer on usine@eu-1, so out-of-memory kills record no process names.";
    const checked = Schema.decodeUnknownSync(ConfigurationView)({
      ...configurationJson,
      workers: configurationJson.workers.map((worker) =>
        worker.name === "eu-1"
          ? {
              ...worker,
              prerequisites: { _tag: "Passed", checkedAt: "2026-10-20T08:00:00.000Z" },
              findings: [finding],
            }
          : worker,
      ),
    });
    const page = await render(() => <WorkerDetail name="eu-1" configuration={checked} />);
    assert.include(text(page), `Preflight findings ${finding}`);
    assert.match(page, /<p id="([^"]+)"[^>]*>Preflight findings<\/p><ul aria-labelledby="\1"/u);
    const without = text(
      await render(() => <WorkerDetail name="eu-1" configuration={configurationFixture()} />),
    );
    assert.notInclude(without, "Preflight findings");
  });

  it("shows an SSH Worker without Docker as degraded, with the reason, and its container settings", async () => {
    const page = text(
      await render(() => <WorkerDetail name="eu-2" configuration={configurationFixture()} />),
    );
    assert.include(page, "Machine, Git, memory, gateway, credentials, and Docker");
    assert.include(page, "Degraded: no container per attempt");
    assert.include(page, "can read each other's credentials");
    assert.include(page, "registry.example/usine-worker:custom");
    assert.include(page, "1.5 CPUs, 6144 MiB, 2048 processes");
  });
});

describe("Repositories page", () => {
  it("lists each repository with its lanes and label standing", async () => {
    const page = text(
      await render(() => <RepositoriesTable repositories={configurationFixture().repositories} />),
    );
    assert.include(page, "1 failed, 1 missing on GitHub");
    assert.include(page, "Proposed");
    assert.include(page, "Not polled yet");
  });

  it("shows project repositories and lanes in configured order to a member who can't edit", async () => {
    const page = text(
      await render(
        () => <ProjectDetail project={usine()} configuration={configurationFixture()} />,
        reader,
      ),
    );
    assert.include(page, "Usine");
    assert.include(page, "basaltbytes/usine");
    assert.include(page, "Ready ready Review review");
  });

  it("says when no repository has the name", async () => {
    const page = text(
      await render(() => (
        <RepositoryDetail owner="basaltbytes" name="nope" configuration={configurationFixture()} />
      )),
    );
    assert.include(page, "Repository not registered");
    assert.include(page, "The configuration has no repository basaltbytes/nope.");
  });
});

describe("Settings page", () => {
  it("reports a supervisor that is not configured, and shows a configured one", async () => {
    const configuration = configurationFixture();
    const unset = text(await render(() => <SettingsPage configuration={configuration} />, reader));
    assert.include(unset, "settings.supervisor Not configured Not configured.");
    const page = text(
      await render(
        () => (
          <SettingsPage
            configuration={ConfigurationView.make({
              ...configuration,
              settings: SettingsView.make({
                ...configuration.settings,
                supervisor: {
                  harness: Harness.make("claude"),
                  model: ModelId.make("claude-sonnet-5-5"),
                  options: [
                    { id: "effort", label: "Effort", value: "medium", valueLabel: "Medium" },
                  ],
                  ownTools: null,
                  unavailable:
                    "Supervisor sessions run in a container, and Podman or Docker isn't installed on the orchestrator host",
                },
              }),
            })}
          />
        ),
        reader,
      ),
    );
    assert.include(page, "settings.supervisor Claude Code · claude-sonnet-5-5 · Medium");
    assert.include(
      page,
      "Supervisor tools Read and search Read and search tools only, inside a read-only container.",
    );
    assert.include(
      page,
      "Supervisor container Unavailable Supervisor sessions run in a container, and Podman or Docker isn't installed on the orchestrator host.",
    );
  });

  it("says a supervisor on the orchestrator host runs with the harness's login and tools, for instance admins only", async () => {
    const configuration = configurationFixture();
    const onHost = (ownTools: string | null) =>
      render(
        () => (
          <SettingsPage
            configuration={ConfigurationView.make({
              ...configuration,
              settings: SettingsView.make({
                ...configuration.settings,
                supervisorPlacement: "host",
                supervisor: {
                  harness: Harness.make("codex"),
                  model: ModelId.make("gpt-6-astra"),
                  options: [
                    { id: "effort", label: "Effort", value: "medium", valueLabel: "Medium" },
                  ],
                  ownTools,
                  unavailable: null,
                },
              }),
            })}
          />
        ),
        reader,
      ).then(text);
    const page = await onHost("Codex lists apply_patch in every thread");
    assert.include(
      page,
      "Supervisor tools All harness tools Full harness tools on the host. Instance admins only.",
    );
    assert.include(page, "Supervisor host Available Runs on the orchestrator host.");
    assert.notInclude(page, "Supervisor container");
    assert.notInclude(page, "read-only container");
    assert.notInclude(page, "Read and search");
  });

  it("shows the UTC count and distinguishes an inactive rule from a paused rule", async () => {
    const rule = { scope: InstanceScope.make(), stream: needStream, active: false };
    const configuration = ConfigurationView.make({
      ...configurationFixture(),
      supervisorEventTurnsToday: 7,
      rules: [
        { ...rule, name: "failures", paused: false },
        { ...rule, name: "checks", paused: true },
      ],
    });
    const page = text(await render(() => <SettingsPage configuration={configuration} />));
    assert.include(page, "Event turns queued today (UTC) · 7");
    assert.include(page, "failures Instance · usine.need · Inactive:");
    assert.include(page, "checks Instance · usine.need · Paused");
  });

  it("shows an instance admin only the rows that aren't fields of the form", async () => {
    const page = text(await render(() => <SettingsPage configuration={configurationFixture()} />));
    assert.include(page, "Status");
    assert.include(page, "Last hint received None since startup");
    assert.notInclude(page, "settings.ci_poll_interval");
  });

  it("lists settings, the operator, the last hint, and tracing with what each does", async () => {
    const page = text(
      await render(() => <SettingsPage configuration={configurationFixture()} />, reader),
    );
    assert.include(page, "settings.ci_poll_interval 60 Seconds between CI status checks.");
    assert.include(page, "settings.max_attempt_minutes Not set No limit.");
    assert.include(page, "settings.max_attempt_tokens 20000000");
    assert.include(page, "settings.max_background_wait_minutes Not set No limit.");
    assert.include(page, "settings.max_reattach_minutes Not set No limit.");
    assert.include(
      page,
      "settings.allow_usage_credits false Claude Code sessions pause at the plan limit until reset.",
    );
    assert.include(
      page,
      "settings.repository_trust members Loads the repository's configuration, except for pull requests from forks.",
    );
    assert.include(page, "settings.output_retention_days Not set Kept forever.");
    assert.include(page, "operator PhilDL");
    assert.include(page, "Last hint received None since startup");
    assert.include(page, "tracing.otlp_url http://localhost:4318/v1/traces");
    assert.include(page, "tracing.service_name usine-eu");
  });
  it("shows the last received hint", async () => {
    const configuration = configurationFixture();
    const at = "2026-10-29T12:00:00.000Z";
    const page = text(
      await render(
        () => (
          <SettingsPage
            configuration={ConfigurationView.make({
              ...configuration,
              settings: SettingsView.make({
                ...configuration.settings,
                lastHintAt: at,
              }),
            })}
          />
        ),
        reader,
      ),
    );
    assert.include(page, `Last hint received ${at}`);
  });
});

/**
 * Returns the markup of the choice control labeled `label`, from its label to the end of the hidden
 * input that holds its value.
 */
const choiceLabeled = (markup: string, label: string): string => {
  const start = markup.indexOf(`>${label}</label>`);
  assert.isAtLeast(start, 0, `the form has a ${label} field`);
  const trigger = markup.indexOf('role="combobox"', start);
  assert.isAtLeast(trigger, 0, `the ${label} field is a choice control`);
  const input = markup.indexOf("<input", trigger);
  return markup.slice(start, markup.indexOf(">", input) + 1);
};

/** Returns the markup of the input labeled `label`, from its label to the end of the input tag. */
const inputLabeled = (markup: string, label: string): string => {
  const start = markup.indexOf(`>${label}</label>`);
  assert.isAtLeast(start, 0, `the form has a ${label} field`);
  const input = markup.indexOf("<input", start);
  assert.isAtLeast(input, 0, `the ${label} field is an input`);
  return markup.slice(start, markup.indexOf(">", input) + 1);
};

describe("Configuration forms", () => {
  const noop = () => {};

  it("edits the supervisor's brain in the settings form", async () => {
    const without = text(
      await render(() => <SettingsFields value={{ settings: {} }} onChange={noop} problems={[]} />),
    );
    assert.include(without, "Run a supervisor");
    assert.notInclude(without, "Supervisor model");
    const markup = await render(() => (
      <SettingsFields
        value={{
          settings: {
            supervisor: { harness: "claude", model: "claude-sonnet-5-5", effort: "medium" },
          },
        }}
        onChange={noop}
        problems={[]}
      />
    ));
    const harness = choiceLabeled(markup, "Supervisor harness");
    assert.include(harness, 'data-slot="brand-mark"');
    assert.include(harness, ">Claude Code</span>");
    assert.include(harness, 'value="claude"');
    assert.include(inputLabeled(markup, "Supervisor model"), 'value="claude-sonnet-5-5"');
    assert.include(inputLabeled(markup, "Supervisor effort"), 'value="medium"');
    assert.include(text(markup), "Runs in a read-only container using instance credentials.");
    assert.notInclude(
      text(markup),
      "Built-in harness tools stay enabled",
      "Claude Code lists only its read tools",
    );

    const kept = capabilitiesFixture().harnessDetails.find(({ id }) => id === "codex")?.ownTools;
    assert(kept !== undefined && kept !== null, "the descriptor says why Codex keeps its tools");
    const codex = text(
      await render(() => (
        <SettingsFields
          value={{
            settings: {
              supervisor: { harness: "codex", model: "gpt-5.6-terra", effort: "medium" },
            },
          }}
          onChange={noop}
          problems={[]}
        />
      )),
    );
    assert.include(
      codex,
      `Built-in harness tools stay enabled inside the read-only container: ${kept}.`,
    );
  });
});
