import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const worker = "infra/desktop-worker-image/Dockerfile";
const workflows = readdirSync(".github/workflows").filter((file) => /\.ya?ml$/u.test(file));

function capture(file, pattern) {
  const match = pattern.exec(readFileSync(file, "utf8"));
  assert.ok(match, `Missing match in ${file} for ${pattern}`);
  return match[1];
}

function* steps(file, action) {
  const workflow = parse(readFileSync(`.github/workflows/${file}`, "utf8"));
  for (const job of Object.values(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith(`${action}@`)) yield step;
    }
  }
}

test("desktop builds and workers use the repository Rust channel", () => {
  const channel = capture("rust-toolchain.toml", /^channel\s*=\s*"([^"]+)"/mu);
  for (const file of [worker, "apps/rune/packaging/linux/build.Dockerfile"]) {
    assert.equal(capture(file, /^ARG RUST_VERSION=(\S+)/mu), channel, file);
    assert.match(readFileSync(file, "utf8"), /^FROM rust:\$\{RUST_VERSION\}-\S+/mu, file);
  }
  for (const file of workflows) {
    for (const step of steps(file, "dtolnay/rust-toolchain")) {
      assert.equal(step.with?.toolchain, channel, file);
    }
  }
});

test("desktop workers install the same nextest and cargo-deny versions as CI", () => {
  const installed = capture(worker, /^RUN cargo install --locked (.+)$/mu).split(/\s+/u);
  const tools = Array.from(steps("ci.yml", "taiki-e/install-action")).flatMap((step) =>
    step.with.tool.split(",").map((tool) => tool.trim()),
  );
  for (const tool of ["cargo-nextest", "cargo-deny"]) {
    const arg = tool.toUpperCase().replace("-", "_") + "_VERSION";
    const pin = capture(worker, new RegExp(`^ARG ${arg}=(\\S+)`, "mu"));
    assert.ok(
      installed.includes(`${tool}@\${${arg}}`),
      `Expected ${worker} to pin ${tool} with ${arg}`,
    );
    assert.deepEqual(
      tools.filter((item) => item.startsWith(`${tool}@`)),
      [`${tool}@${pin}`],
    );
  }
});
