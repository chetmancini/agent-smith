import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { ExtensionContext, ToolResultEvent } from "@mariozechner/pi-coding-agent";

import agentSmithPiExtension from "../../.pi/extensions/agent-smith";

interface RegisteredCommand {
  description: string;
  handler: (args: string) => unknown;
}

describe("Pi extension", () => {
  // This integration case starts two real hook processes and their test runners.
  test("post-edit tests use the Pi project for both relative and absolute paths", () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi project ")));
    const oldPath = process.env.PATH;
    const oldMetrics = process.env.METRICS_DIR;
    try {
      process.env.PATH = cwd + delimiter + oldPath;
      process.env.METRICS_DIR = join(cwd, "metrics");
      const src = join(cwd, "sample.py");
      const target = join(cwd, "test_sample.py");
      writeFileSync(src, "");
      writeFileSync(target, "");
      writeFileSync(join(cwd, "pytest"), '#!/bin/sh\nprintf "%s|%s\\n" "$(pwd -P)" "$1" >> "$0.log"\n', {
        mode: 0o700,
      });

      let onResult: ((event: ToolResultEvent, ctx: ExtensionContext) => unknown) | undefined;
      agentSmithPiExtension({
        on(name, handler) {
          if (name === "tool_result") onResult = handler as typeof onResult;
        },
        registerCommand() {},
        sendUserMessage() {},
      });
      const ctx = {
        cwd,
        sessionManager: { getSessionId: () => "test", getLeafId: () => null, getSessionFile: () => null },
      };
      for (const [toolName, path] of [
        ["edit", "sample.py"],
        ["write", src],
      ]) {
        onResult?.({ toolName, input: { path }, isError: false, toolCallId: toolName, content: [] }, ctx);
      }
      expect(readFileSync(join(cwd, "pytest.log"), "utf8")).toBe(`${cwd}|${target}\n`.repeat(2));
    } finally {
      process.env.PATH = oldPath;
      if (oldMetrics === undefined) delete process.env.METRICS_DIR;
      else process.env.METRICS_DIR = oldMetrics;
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);

  test("Agent Smith aliases forward full registered command names", async () => {
    const commands = new Map<string, RegisteredCommand>();
    const sentMessages: string[] = [];
    const pi = {
      on: () => {},
      registerCommand: (name: string, command: RegisteredCommand) => {
        commands.set(name, command);
      },
      sendUserMessage: (message: string) => {
        sentMessages.push(message);
      },
    };

    agentSmithPiExtension(pi);

    expect([...commands.keys()].sort()).toEqual([
      "agent-smith:analyze",
      "agent-smith:analyze-fast",
      "agent-smith:upgrade-settings",
    ]);

    await commands.get("agent-smith:analyze")?.handler("  --sessions 20  ");
    await commands.get("agent-smith:analyze-fast")?.handler("");
    await commands.get("agent-smith:upgrade-settings")?.handler(" --tool pi ");

    expect(sentMessages).toEqual([
      "/agent-smith:analyze --sessions 20",
      "/agent-smith:analyze-fast",
      "/agent-smith:upgrade-settings --tool pi",
    ]);
  });
});
