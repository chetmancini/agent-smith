import { spawnSync } from "node:child_process"
import { accessSync, constants, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"

// Source lives in src/lib and the published entry point is dist/index.js.
// Never search the OpenCode project, PATH, or neighboring npm packages.
const pluginDir = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../../" : "../", import.meta.url))
const checkoutBinary = basename(pluginDir) === "opencode-plugin" && basename(dirname(pluginDir)) !== "node_modules"
  ? join(pluginDir, "..", "agent-smith-blood", "agent-smith")
  : undefined

interface MetricEvent {
  ts: string
  tool: string
  session_id: string
  event_type: string
  metadata: unknown
}

export function nativeBinary(): string | undefined {
  const mode = process.env.AGENT_SMITH_RUNTIME || "auto"
  if (mode !== "auto" && mode !== "blood") return
  const binary = process.env.AGENT_SMITH_BLOOD_BIN || checkoutBinary
  if (!binary || !isAbsolute(binary)) return
  try {
    accessSync(binary, constants.X_OK)
    if (statSync(binary).isFile()) return binary
  } catch {
    // The source checkout and standalone npm package also work without Blood.
  }
}

export function dispatchMetric(event: MetricEvent, dir: string): "dispatched" | "fallback" {
  const binary = nativeBinary()
  if (!binary) return "fallback"

  // Keep potentially sensitive payloads off the process command line.
  const { error } = spawnSync(binary, [
    "emit", event.event_type, "--tool", event.tool, "--session-id", event.session_id,
    "--ts", event.ts, "--metadata-stdin",
  ], {
    env: { ...process.env, METRICS_DIR: dir },
    input: JSON.stringify(event.metadata),
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 3000,
  })
  // Retry only if the child could not start. Timeouts and nonzero exits can
  // follow a successful write, so replaying those could duplicate the event.
  const code = error && "code" in error ? error.code : undefined
  return code === "ENOENT" || code === "EACCES" || code === "ENOEXEC" ? "fallback" : "dispatched"
}
