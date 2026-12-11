import type { Schema } from "effect";

/**
 * The form JSON that the server reads from the texts that the configuration editor's tests show
 * or type, so that the mocked draft endpoint answers as the server would.
 */

/** The stored value of each entity kind that the mocked configuration API serves. */
export const storedValues = {
  worker: {
    name: "local",
    kind: "local",
    max_concurrent_attempts: 2,
  },
  binding: {
    name: "instance-admin",
    member: 1,
    role: "admin",
    scope: {
      _tag: "Instance",
    },
  },
  project: {
    id: "usine",
    name: "Usine",
    repositories: ["basaltbytes/usine"],
    lanes: [
      {
        name: "Ready",
        sources: [
          {
            label: "ready",
          },
        ],
      },
      {
        name: "Review",
        sources: [
          {
            label: "review",
          },
        ],
      },
    ],
  },
  settings: {
    version: 1,
    settings: {
      poll_interval: 60,
      max_children: 4,
      upgrade_channel: "latest",
      upgrade_mode: "propose",
    },
    webhooks: {
      mode: "off",
    },
  },
  repository: {
    name: "basaltbytes/usine",
    tags: [],
    lanes: [
      {
        name: "Ready",
        sources: [
          {
            label: "ready",
          },
        ],
      },
      {
        name: "Review",
        sources: [
          {
            label: "review",
          },
        ],
      },
    ],
  },
  loop: {
    name: "usine/start-dev",
    trigger: {
      on: "github.issue",
      if: "true",
    },
    selector: {
      _tag: "None",
    },
    approval: "none",
    maxCycles: 3,
    ci: {
      _tag: "None",
    },
    check: {
      _tag: "None",
    },
    labels: {
      _tag: "None",
    },
    permissions: "write",
    priority: {
      _tag: "None",
    },
    step: "run",
    agent: "developer",
    body: "Implement {{ item.title }}.\n",
  },
  agent: {
    name: "developer",
    harness: "codex",
    model: "gpt-6.1-sol",
    effort: "high",
    persona: "Implement.\n",
  },
  label: {
    name: "ready",
    color: "0e8a16",
    description: "Ready for work",
  },
} as const;

/** Texts with the form JSON that the server reads from them. */
export const readDrafts = [
  {
    text: "name: local\nkind: local\nmax_concurrent_attempts: 2\n",
    value: {
      name: "local",
      kind: "local",
      max_concurrent_attempts: 2,
    },
  },
  {
    text: "name: instance-admin\nmember: 1\nrole: admin\nscope: { _tag: Instance }\n",
    value: {
      name: "instance-admin",
      member: 1,
      role: "admin",
      scope: {
        _tag: "Instance",
      },
    },
  },
  {
    text: "id: usine\nname: Usine\nrepositories: [basaltbytes/usine]\nlanes:\n  - name: Ready\n    sources: [{ label: ready }]\n  - name: Review\n    sources: [{ label: review }]\n",
    value: {
      id: "usine",
      name: "Usine",
      repositories: ["basaltbytes/usine"],
      lanes: [
        {
          name: "Ready",
          sources: [
            {
              label: "ready",
            },
          ],
        },
        {
          name: "Review",
          sources: [
            {
              label: "review",
            },
          ],
        },
      ],
    },
  },
  {
    text: "version: 1\nsettings:\n  poll_interval: 60\n  max_children: 4\n  upgrade_channel: latest\n  upgrade_mode: propose\nwebhooks: { mode: off }\n",
    value: {
      version: 1,
      settings: {
        poll_interval: 60,
        max_children: 4,
        upgrade_channel: "latest",
        upgrade_mode: "propose",
      },
      webhooks: {
        mode: "off",
      },
    },
  },
  {
    text: "name: basaltbytes/usine\ntags: []\nlanes:\n  - name: Ready\n    sources: [{ label: ready }]\n  - name: Review\n    sources: [{ label: review }]\n",
    value: {
      name: "basaltbytes/usine",
      tags: [],
      lanes: [
        {
          name: "Ready",
          sources: [
            {
              label: "ready",
            },
          ],
        },
        {
          name: "Review",
          sources: [
            {
              label: "review",
            },
          ],
        },
      ],
    },
  },
  {
    text: '---\ntrigger: { on: issue, if: "true" }\nagent: developer\n---\nImplement {{ item.title }}.\n',
    value: {
      name: "usine/start-dev",
      trigger: {
        on: "github.issue",
        if: "true",
      },
      selector: {
        _tag: "None",
      },
      approval: "none",
      maxCycles: 3,
      ci: {
        _tag: "None",
      },
      check: {
        _tag: "None",
      },
      labels: {
        _tag: "None",
      },
      permissions: "write",
      priority: {
        _tag: "None",
      },
      step: "run",
      agent: "developer",
      body: "Implement {{ item.title }}.\n",
    },
  },
  {
    text: "---\nharness: codex\nmodel: gpt-6.1-sol\neffort: high\n---\nImplement.\n",
    value: {
      name: "developer",
      harness: "codex",
      model: "gpt-6.1-sol",
      effort: "high",
      persona: "Implement.\n",
    },
  },
  {
    text: "name: local\nkind: local\nmax_concurrent_attempts: 4\n",
    value: {
      name: "local",
      kind: "local",
      max_concurrent_attempts: 4,
    },
  },
  {
    text: "name: local\nkind: local\nmax_concurrent_attempts: 5\n",
    value: {
      name: "local",
      kind: "local",
      max_concurrent_attempts: 5,
    },
  },
  {
    text: "name: local\nkind: ssh\nroot: /work\nprovisioner:\n  provider: hetzner\n  token_env: HETZNER_TOKEN\n  server_type: cx23\n  location: fsn1\n  image: snapshot\n  ssh_key: usine\n  labels: { example.com/team: development }\n",
    value: {
      name: "local",
      kind: "ssh",
      root: "/work",
      provisioner: {
        provider: "hetzner",
        token_env: "HETZNER_TOKEN",
        server_type: "cx23",
        location: "fsn1",
        image: "snapshot",
        ssh_key: "usine",
        labels: {
          "example.com/team": "development",
        },
      },
    },
  },
  {
    text: 'name: local\nkind: ssh\nroot: /work\nprovisioner:\n  provider: hetzner\n  token_env: HCLOUD_TOKEN\n  server_type: cx33\n  location: nbg1\n  image: "123"\n  ssh_key: usine\n',
    value: {
      name: "local",
      kind: "ssh",
      root: "/work",
      provisioner: {
        provider: "hetzner",
        token_env: "HCLOUD_TOKEN",
        server_type: "cx33",
        location: "nbg1",
        image: "123",
        ssh_key: "usine",
      },
    },
  },
  {
    text: "name: local\nkind: ssh\nroot: /home/boxd/.usine\nprovisioner:\n  provider: boxd\n  token_env: BOXD_TOKEN\n  region: fra\n  size: 2x8\n  snapshot: usine-attempt\n  isolated: false\n",
    value: {
      name: "local",
      kind: "ssh",
      root: "/home/boxd/.usine",
      provisioner: {
        provider: "boxd",
        token_env: "BOXD_TOKEN",
        region: "fra",
        size: "2x8",
        snapshot: "usine-attempt",
        isolated: false,
      },
    },
  },
  {
    text: "name: local\nkind: cloudflare\nworker_url: https://worker.example.com\naccess_client_id_env: ACCESS_ID\naccess_client_secret_env: ACCESS_SECRET\nimage: usine\nllm_providers:\n  - provider: openai\n    api_key_env: OPENAI_KEY\n",
    value: {
      name: "local",
      kind: "cloudflare",
      worker_url: "https://worker.example.com",
      access_client_id_env: "ACCESS_ID",
      access_client_secret_env: "ACCESS_SECRET",
      image: "usine",
      llm_providers: [
        {
          provider: "openai",
          api_key_env: "OPENAI_KEY",
        },
      ],
    },
  },
  {
    text: "name: local\nkind: ssh\nroot: /home/boxd/.usine\nprovisioner:\n  provider: boxd\n  token_env: BOXD_TOKEN\n  snapshot: usine-attempt\n",
    value: {
      name: "local",
      kind: "ssh",
      root: "/home/boxd/.usine",
      provisioner: {
        provider: "boxd",
        token_env: "BOXD_TOKEN",
        snapshot: "usine-attempt",
      },
    },
  },
  {
    text: "name: local\nkind: ssh\nroot: /home/boxd/.usine\nprovisioner:\n  provider: boxd\n  token_env: BOXD_TOKEN\n  snapshot: usine-attempt\n  egress: [registry.npmjs.org]\n",
    value: {
      name: "local",
      kind: "ssh",
      root: "/home/boxd/.usine",
      provisioner: {
        provider: "boxd",
        token_env: "BOXD_TOKEN",
        snapshot: "usine-attempt",
        egress: ["registry.npmjs.org"],
      },
    },
  },
  {
    text: '---\ntrigger: { on: issue, if: "true" }\nagent: developer\nselector: { repos: [BasaltBytes/Usine], tags: [Team] }\n---\nImplement.',
    value: {
      name: "usine/start-dev",
      trigger: {
        on: "github.issue",
        if: "true",
      },
      selector: {
        _tag: "Some",
        value: {
          repos: ["BasaltBytes/Usine"],
          tags: ["Team"],
        },
      },
      approval: "none",
      maxCycles: 3,
      ci: {
        _tag: "None",
      },
      check: {
        _tag: "None",
      },
      labels: {
        _tag: "None",
      },
      permissions: "write",
      priority: {
        _tag: "None",
      },
      step: "run",
      agent: "developer",
      body: "Implement.",
    },
  },
  {
    text: '---\ntrigger: { on: issue, if: "true" }\nagent: developer\n---\nImplement.',
    value: {
      name: "usine/start-dev",
      trigger: {
        on: "github.issue",
        if: "true",
      },
      selector: {
        _tag: "None",
      },
      approval: "none",
      maxCycles: 3,
      ci: {
        _tag: "None",
      },
      check: {
        _tag: "None",
      },
      labels: {
        _tag: "None",
      },
      permissions: "write",
      priority: {
        _tag: "None",
      },
      step: "run",
      agent: "developer",
      body: "Implement.",
    },
  },
  {
    text: '---\ntrigger: { on: issue, if: "true" }\nagent: developer\nmax_cycles: 4\n---\nImplement.',
    value: {
      name: "usine/start-dev",
      trigger: {
        on: "github.issue",
        if: "true",
      },
      selector: {
        _tag: "None",
      },
      approval: "none",
      maxCycles: 4,
      ci: {
        _tag: "None",
      },
      check: {
        _tag: "None",
      },
      labels: {
        _tag: "None",
      },
      permissions: "write",
      priority: {
        _tag: "None",
      },
      step: "run",
      agent: "developer",
      body: "Implement.",
    },
  },
] satisfies ReadonlyArray<{ readonly text: string; readonly value: Schema.JsonObject }>;

/** The form JSON of a new loop and a new agent, named `usine/draft-loop` and `beta`. */
export const templateValues = {
  loop: {
    name: "usine/draft-loop",
    trigger: {
      on: "github.issue",
      if: 'item.state == "OPEN" && item.labels.nodes.exists(label, label.name == "ready-for-agent")',
    },
    selector: {
      _tag: "None",
    },
    approval: "none",
    maxCycles: 3,
    ci: {
      _tag: "None",
    },
    check: {
      _tag: "None",
    },
    labels: {
      _tag: "None",
    },
    permissions: "write",
    priority: {
      _tag: "None",
    },
    step: "run",
    agent: "developer",
    body: "\nComplete issue #{{ item.number }}: {{ item.title }}.\n",
  },
  agent: {
    name: "beta",
    harness: "codex",
    model: "gpt-6-astra",
    effort: "medium",
    persona:
      "\nComplete one repository task at a time. Follow the repository instructions, run the required checks, and record any blocker on the issue or pull request.\n",
  },
} as const;
