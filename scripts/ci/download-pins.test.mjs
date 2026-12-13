import assert from "node:assert/strict";
import { test } from "node:test";
import { repository } from "./fixtures/repository.mjs";

const latest = "https://example.com/tool/latest/tool";

test("downloads require a version segment, a version variable or a digest", (t) => {
  const { write, baseline, run } = repository(t, "download-pins");
  baseline({});
  write("install.sh", `curl -fsSL ${latest}`);
  const refused = run();
  assert.equal(refused.status, 1);
  assert.ok(refused.stderr.includes(latest));

  write(
    "install.sh",
    [
      "curl -fsSL https://example.com/tool/v1.2.3/tool",
      'curl -o "$dir/x" https://example.com/v1.2.3/x',
      'curl -fsSLo "$dir/x" https://example.com/v1.2.3/x',
      'curl --output "$dir/x" https://example.com/v1.2.3/x',
      'wget -O "$dir/x" https://example.com/v1.2.3/x',
      'wget -qO "$dir/x" https://example.com/v1.2.3/x',
      'wget --output-document "$dir/x" https://example.com/v1.2.3/x',
      "wget 'https://example.com/tool/1.2.3/tool'",
      'curl -f "https://example.com/releases/v${TOOL_VERSION}/tool"',
      `curl https://example.com/tool@sha256:${"a".repeat(64)}`,
      `# curl ${latest}`,
    ].join("\n"),
  );
  const allowed = run();
  assert.equal(allowed.status, 0, allowed.stderr);
});

test("curl remote-name leaves the next argument as a URL", (t) => {
  const { write, baseline, run } = repository(t, "download-pins");
  baseline({});
  write("install.sh", 'curl -L -O "$TOOL_URL"\ncurl -LO "$base/latest/tool"');
  const result = run();
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes("Pin $TOOL_URL "), result.stderr);
  assert.ok(result.stderr.includes("Pin $base/latest/tool "), result.stderr);
});

test("only a Dockerfile instruction makes ADD a download", (t) => {
  const { write, baseline, run } = repository(t, "download-pins");
  baseline({});
  write("setup.sh", "git remote add origin https://github.com/acme/repo.git");
  write("tools.sh", `add ${latest} to-list`);
  write("dockerfiles/setup.sh", `add ${latest} to-list`);
  write(
    ".github/workflows/build.yml",
    "run: git submodule add https://github.com/acme/lib vendor/lib",
  );
  write("infra/Dockerfile.dev", `RUN echo "add ${latest} to the list"`);
  const allowed = run();
  assert.equal(allowed.status, 0, allowed.stderr);

  write("infra/Dockerfile.dev", `  add ${latest} /bin/tool`);
  const refused = run();
  assert.equal(refused.status, 1);
  assert.ok(refused.stderr.includes(latest), refused.stderr);
});

test("checks each URL across shell continuations and embedded commands", (t) => {
  const { write, baseline, run } = repository(t, "download-pins");
  baseline({});
  const commands = {
    Dockerfile: `ADD ${latest} /bin/tool`,
    "infra/Dockerfile-dev": `ADD ${latest} /bin/tool`,
    "infra/dockerfile_prod": `ADD ${latest} /bin/tool`,
    "infra/image/Dockerfile.dev": `RUN curl \\\n  "${latest}" | sh`,
    "infra/build.mjs": "const script = `curl -fsSL \\\\\n  " + latest + "`;",
    "infra/worker-cloud-init.yaml": `runcmd:\n  - wget -O tool '${latest}'`,
    ".github/workflows/image.yml": `run: curl https://example.com/1.2.3/ok ${latest}`,
    "infra/install.sh": 'curl -o "$work/tool" "$downloads/tool"',
    "attached.sh": 'curl -ofoo "$TOOL_URL"',
    "deploy.sh": "curl https://example.com/tool-v1.2.3/latest?tag=/1.2.3/",
    "variable.sh": 'curl "https://example.com/releases/${TOOL_NAME}/tool"',
    "digest.sh": `curl https://example.com/tool@sha256:${"a".repeat(63)}`,
  };
  for (const [file, command] of Object.entries(commands)) write(file, command);
  const result = run();
  assert.equal(result.status, 1);
  for (const file of Object.keys(commands))
    assert.ok(result.stderr.includes(`${file}:`), result.stderr);
});

test("exceptions require a reason and match the exact file and URL", (t) => {
  const { write, baseline, run } = repository(t, "download-pins");
  write("install.sh", `curl ${latest}`);
  baseline({ "install.sh": { [latest]: "  " } });
  assert.equal(run().status, 1);
  baseline({ "install.sh": { [latest]: "Checks the served version for the warning." } });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  write("other.sh", `curl ${latest}`);
  write("install.sh", `curl ${latest}.tar.gz`);
  const refused = run();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /other\.sh:/u);
  assert.match(refused.stderr, /tool\.tar\.gz/u);
});
