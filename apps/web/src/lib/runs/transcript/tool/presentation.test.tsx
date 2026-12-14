import type { ToolCall } from "~/lib/runs/transcript/model";
import { burstSummary, callActivityLabel } from "~/lib/runs/transcript/grouping/summary";
import { Option, Schema } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { assert, describe, it } from "vitest";
import { presentFile } from "~/lib/runs/transcript/tool/files";
import { presentTool } from "~/lib/runs/transcript/tool/presentation";
import { ToolSections } from "~/components/runs/transcript/tool/content";

describe("file presentation", () => {
  it("summarizes a read request without claiming its limit was the number of lines returned", () => {
    const input = Schema.Json.make({ path: "src/count.ts", offset: 48, limit: 8 });
    const source = "const count = 1;\n\n[12 more lines in file. Use offset=49 to continue.]";
    const output = Schema.Json.make({ content: [{ type: "text", text: source }] });
    const view = presentFile(input, output, "read");

    assert.equal(view.subject, "src/count.ts · From line 48 · up to 8 lines");
    assert.isEmpty(view.input);
    const text = view.output.find((section) => section._tag === "Code");
    assert.isDefined(text);
    assert.equal(text.text, source);
    assert.deepEqual(input, { path: "src/count.ts", offset: 48, limit: 8 });
    assert.deepEqual(output, { content: [{ type: "text", text: source }] });
  });

  it("does not invent a starting line when the recorded offset is invalid", () => {
    const view = presentFile({ path: "src/count.ts", offset: -1, limit: 8 }, "Result", "read");
    assert.equal(view.subject, "src/count.ts · up to 8 lines");
    const options = view.input.find((section) => section._tag === "Fields");
    assert.isDefined(options);
    assert.deepInclude(options.fields, { label: "Offset", value: -1 });
  });

  it("preserves Claude's recorded source numbers without adding relative line numbers", () => {
    const source = "48:const before = 1;\n49:const after = 2;";
    const view = presentFile(
      Schema.Json.make({ file_path: "src/count.ts", offset: 48, limit: 8 }),
      Schema.Json.make([{ type: "text", text: source }]),
      "read",
    );
    const markup = renderToStaticMarkup(<ToolSections sections={view.output} category="read" />);
    const visibleText = markup.replace(/<[^>]*>/gu, "");

    assert.equal(view.subject, "src/count.ts · From line 48 · up to 8 lines");
    assert.equal(visibleText, `src/count.ts${source}`);
  });

  it.each([null, { error: "Access denied" }])(
    "keeps the request cue available when a read has no source output: %s",
    (output) => {
      const view = presentFile(
        Schema.Json.make({ file_path: "src/count.ts", offset: 48, limit: 8 }),
        output,
        "read",
      );
      assert.equal(view.subject, "src/count.ts · From line 48 · up to 8 lines");
      assert.isEmpty(view.input);
    },
  );

  it("shows Pi's recorded patch before its confirmation and metadata", () => {
    const input = Schema.Json.make({
      path: "src/count.ts",
      edits: [{ oldText: "const before = 1;", newText: "const after = 2;" }],
    });
    const output = Schema.Json.make({
      content: [{ type: "text", text: "Successfully replaced 1 block in src/count.ts." }],
      details: {
        patch:
          "--- src/count.ts\n+++ src/count.ts\n@@ -1 +1 @@\n-const before = 1;\n+const after = 2;\n",
        diff: "-1 const before = 1;\n+1 const after = 2;",
        firstChangedLine: 1,
      },
    });
    const view = presentFile(input, output, "edit");
    const markup = renderToStaticMarkup(<ToolSections sections={view.output} category="edit" />);

    assert.include(markup, "src/count.ts");
    assert.include(markup, "-const before = 1;");
    assert.include(markup, "+const after = 2;");
    assert.include(markup, "Successfully replaced 1 block in src/count.ts.");
    assert.include(markup, "First changed line");
    assert.isBelow(markup.indexOf("+const after = 2;"), markup.indexOf("Successfully replaced"));
    assert.isBelow(markup.indexOf("Successfully replaced"), markup.indexOf("First changed line"));
    assert.strictEqual(markup.split("const before = 1;").length - 1, 1);
  });

  it("keeps Claude's replacement text before its confirmation when no patch was returned", () => {
    const view = presentFile(
      Schema.Json.make({
        file_path: "/repo/src/count.ts",
        old_string: "const before = 1;",
        new_string: "const after = 2;",
        replace_all: false,
      }),
      Schema.Json.make([{ type: "text", text: "The file has been updated successfully." }]),
      "edit",
    );
    const markup = renderToStaticMarkup(
      <>
        <ToolSections sections={view.input} category="edit" />
        <ToolSections sections={view.output} category="edit" />
      </>,
    );

    assert.include(markup, "Before");
    assert.include(markup, "After");
    assert.include(markup, "const before = 1;");
    assert.include(markup, "const after = 2;");
    assert.include(markup, "The file has been updated successfully.");
    assert.isBelow(markup.indexOf("const before = 1;"), markup.indexOf("const after = 2;"));
    assert.isBelow(markup.indexOf("const after = 2;"), markup.indexOf("The file has been updated"));
  });
});

describe("MCP tool presentation", () => {
  it("titles a Claude MCP call by its operation and keeps the full name", () => {
    const view = presentTool({
      key: "call-1",
      name: "mcp__usine__overview",
      start: Option.some({ input: Schema.Json.make({ view: "attention" }) }),
      state: { _tag: "Running" },
    });
    assert.equal(view.title, "overview");
    assert.equal(view.name, "mcp__usine__overview");
    assert.equal(view.subject, "attention");
  });
});

describe("supervisor tool presentation", () => {
  const running = (name: string, input: Schema.Json): ToolCall => ({
    key: "call",
    name,
    start: Option.some({ input }),
    state: { _tag: "Running" },
  });

  it("distinguishes a task lookup from delegation and groups calls by target", () => {
    const task = (item: number) => running("task", { owner: "org", repository: "repo", item });
    const view = presentTool(task(1313));
    assert.equal(callActivityLabel(view), "Running task");
    assert.equal(view.subject, "org/repo#1313");
    assert.equal(
      burstSummary({ tools: [task(1313), task(12), task(1313)] }),
      "Task org/repo#1313 (2 calls) · task org/repo#12",
    );
    assert.equal(presentTool(running("Task", { prompt: "Check it." })).title, "Delegated a task");
    assert.equal(presentTool(running("task", { task: "Check it." })).title, "Delegated a task");
  });

  it("names the plugin operation in a bare supervisor call", () => {
    const call = running("callOperation", {
      operation: "sentry.recheck",
      body: { parameters: {}, repository: null },
    });
    assert.equal(presentTool(call).subject, "sentry.recheck");
    assert.equal(burstSummary({ tools: [call] }), "Call operation sentry.recheck");
  });

  it("takes operation targets from the endpoint path and reserves instance for unscoped calls", () => {
    const revision = running("configurationRevision", { number: 12 });
    const revert = running("revertConfigurationRevision", { number: 12 });
    assert.equal(presentTool(revision).subject, "12");
    assert.equal(burstSummary({ tools: [revert] }), "Revert configuration revision 12");
    assert.equal(presentTool(running("configurationRevision", {})).subject, "0 parameters");
    assert.equal(presentTool(running("configurationHead", {})).subject, "instance");
    assert.equal(
      presentTool(running("runOutput", { runId: "run-1", name: "report" })).subject,
      "run-1 / report",
    );
  });

  it("shows the repository or parameter count for operations targeted by the request body", () => {
    const rerun = running("rerunWorkflow", {
      body: { repository: "usine", workflowRunId: 7431, failedOnly: true },
    });
    assert.equal(burstSummary({ tools: [rerun] }), "Rerun workflow usine");
    const reset = running("resetCycleBudget", { body: { askId: "ask-1" } });
    assert.equal(presentTool(reset).subject, "1 parameter");
  });

  it("names the lane of a Codex operation and leaves other servers' arguments alone", () => {
    const lane = (namespace: string) =>
      running("dynamic_tool", {
        type: "dynamicToolCall",
        namespace,
        tool: "boardLaneItems",
        arguments: { project: "editor", lane: "review", offset: 50 },
      });
    const view = presentTool(lane("usine"));
    assert.equal(callActivityLabel(view), "Running boardLaneItems");
    assert.equal(view.subject, "editor / review");
    assert.equal(burstSummary({ tools: [lane("usine")] }), "Board lane items editor / review");
    assert.equal(presentTool(lane("plugin")).subject, "3 parameters");
    assert.equal(
      presentTool(running("mcp__plugin__overview", { view: "attention" })).subject,
      "1 parameter",
    );
  });
});
