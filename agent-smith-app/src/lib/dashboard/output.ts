import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import type { CliIO } from "../../cli";
import { createTerminalTheme, type TerminalTheme } from "../terminal-theme";
import { renderHtml } from "./html";
import { serveDashboard } from "./live";
import { collectDashboard } from "./data";
import { type DashboardFormat, type Scope, summarize } from "./model";
import { renderTerminal } from "./terminal";

type Output = Pick<CliIO, "stdout" | "stderr">;

function save(file: string, content: string) {
  writeFileSync(file, content, { mode: 0o600, flag: "wx" });
}

function launchBrowser(file: string) {
  const [launcher, ...args] =
    process.platform === "win32"
      ? ["rundll32.exe", "url.dll,FileProtocolHandler", file.startsWith("http://") ? file : pathToFileURL(file).href]
      : [process.platform === "darwin" ? "open" : "xdg-open", file];
  const result = spawnSync(launcher, args, { stdio: "ignore" });
  return {
    launcher,
    reason: result.status === 0 ? "" : (result.error?.message ?? result.signal ?? `exit ${result.status}`),
  };
}

export async function openDashboard(scope: Scope, live: boolean, io: Output, details = false): Promise<number> {
  if (live)
    return serveDashboard(scope, details, (url) => {
      io.stdout(`Live dashboard: ${url}\nPress Ctrl+C to stop.\n`);
      const { reason } = launchBrowser(url);
      if (reason) io.stderr(`Browser launch failed (${reason}). Open the URL above.\n`);
    });
  const file = resolve(tmpdir(), `agent-smith-${randomUUID()}.html`);
  save(file, renderHtml(collectDashboard(undefined, scope, details)));
  const { launcher, reason } = launchBrowser(file);
  if (reason) {
    io.stderr(`Could not open the dashboard with ${launcher} (${reason}). Open this file in your browser.\n${file}\n`);
    return 1;
  }
  io.stdout(`Opened dashboard: ${file}\n`);
  return 0;
}

export function writeDashboard(
  scope: Scope,
  details: boolean,
  format: DashboardFormat,
  output: string | undefined,
  io: Output,
  theme: TerminalTheme,
): number {
  const data = collectDashboard(undefined, scope, details, format);
  let content: string;
  if (format === "html") content = renderHtml(data);
  else {
    const model = summarize(data);
    content =
      format === "json"
        ? `${JSON.stringify({ generatedAt: data.generatedAt, scope: data.scope, ...model }, null, 2)}\n`
        : renderTerminal(data, model, output ? createTerminalTheme() : theme, output ? 88 : process.stdout.columns);
  }
  if (output) {
    save(output, content);
    io.stdout(`Dashboard saved to ${output}\n`);
  } else io.stdout(content);
  return 0;
}
