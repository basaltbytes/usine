import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { workflowFiles, workflowSteps } from "./workflow-steps.mjs";

const worker = "infra/desktop-worker-image/Dockerfile";

function capture(file, pattern) {
  const match = pattern.exec(readFileSync(file, "utf8"));
  assert.ok(match, `Missing match in ${file} for ${pattern}`);
  return match[1];
}

const stepsUsing = (action, files) =>
  workflowSteps(files).filter(({ step }) => step.uses?.startsWith(`${action}@`));

test("desktop builds and workers use the repository Rust channel", () => {
  const channel = capture("rust-toolchain.toml", /^channel\s*=\s*"([^"]+)"/mu);
  for (const file of [worker, "apps/rune/packaging/linux/build.Dockerfile"]) {
    assert.equal(capture(file, /^ARG RUST_VERSION=(\S+)/mu), channel, file);
    assert.match(readFileSync(file, "utf8"), /^FROM rust:\$\{RUST_VERSION\}-\S+/mu, file);
  }
  for (const { file, step } of stepsUsing("dtolnay/rust-toolchain", workflowFiles())) {
    assert.equal(step.with?.toolchain, channel, file);
  }
});

test("desktop workers install the same nextest and cargo-deny versions as CI", () => {
  const installed = capture(worker, /^RUN cargo install --locked (.+)$/mu).split(/\s+/u);
  const tools = stepsUsing("taiki-e/install-action", workflowFiles()).flatMap(({ step }) =>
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
      [...new Set(tools.filter((item) => item.startsWith(`${tool}@`)))],
      [`${tool}@${pin}`],
    );
  }
});
