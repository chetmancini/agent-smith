/**
 * Shared metrics emission library for agent-smith
 * TypeScript port of hooks/lib/metrics.sh
 *
 * Appends structured JSONL events to ~/.config/agent-smith/events.jsonl
 * Never throws — all operations are wrapped in try/catch
 */

import { existsSync, mkdirSync, appendFileSync, writeFileSync, readFileSync, chmodSync, unlinkSync, rmSync } from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { dispatchMetric } from "./native"

// Configuration - use getters for testability (env vars can be set per-test)
function isMetricsEnabled(): boolean {
  return process.env.AGENT_METRICS_ENABLED !== "0"
}

function getMetricsDir(): string {
  return process.env.METRICS_DIR || join(process.env.HOME || homedir(), ".config", "agent-smith")
}

function getMetricsFile(): string {
  return join(getMetricsDir(), "events.jsonl")
}

const TOOL_NAME = "opencode"

// State
let metricsSessionId: string | null = null
const sessionStartTsBySessionId = new Map<string, number>()
const testFailCounts = new Map<string, number>()

export interface ToolFailureDetails {
  exitCode?: number | string
  stderrText?: string
  stdoutText?: string
  filePath?: string
  turnId?: string
  toolUseId?: string
}

/**
 * Reset all module state (for testing only)
 */
export function resetMetricsState(): void {
  metricsSessionId = null
  sessionStartTsBySessionId.clear()
  testFailCounts.clear()
}

/**
 * Ensure metrics directory exists with proper permissions
 */
function ensureMetricsDir(): void {
  try {
    const dir = getMetricsDir()
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
  } catch {
    // Silently ignore — never block the agent
  }
}

/**
 * Derive a stable session ID from a string (SHA-256 truncated to 12 chars)
 */
export function deriveSessionId(input: string): string {
  if (!input) {
    return `${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}-${process.pid}`
  }
  return createHash("sha256").update(input).digest("hex").slice(0, 12)
}

function sanitizeMetricString(str: string): string {
  return str.replace(/[\x00-\x07\x0b\x0e-\x1f\x7f]/g, "")
}

function sanitizeMetricValue(value: unknown): unknown {
  if (typeof value === "string") {
    return sanitizeMetricString(value)
  }

  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeMetricValue(entry))
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, sanitizeMetricValue(entry)])
    )
  }

  return value
}

export function normalizeExitCode(exitCode: unknown): number | undefined {
  if (typeof exitCode === "number" && Number.isInteger(exitCode)) {
    return exitCode
  }

  if (typeof exitCode === "string" && /^\d+$/.test(exitCode)) {
    return Number.parseInt(exitCode, 10)
  }

  return undefined
}

function resolveDerivedSessionId(sessionId?: string): string | null {
  if (sessionId) {
    return deriveSessionId(sessionId)
  }

  return metricsSessionId
}

/**
 * Truncate a string to N characters, handling split escape sequences
 */
export function truncateStr(str: string, max = 500): string {
  if (str.length <= max) return str

  let truncated = str.slice(0, max)

  // Count trailing backslashes — odd count means we split an escape sequence
  const trailingBackslashes = truncated.match(/\\+$/)
  if (trailingBackslashes && trailingBackslashes[0].length % 2 === 1) {
    truncated = truncated.slice(0, -1)
  }

  return truncated + "..."
}

/**
 * Low-level emit — appends one JSONL line
 */
export function emitMetric(eventType: string, metadata: Record<string, unknown>, sessionId?: string): void {
  if (!isMetricsEnabled()) return

  try {
    ensureMetricsDir()

    const event = {
      ts: new Date().toISOString(),
      tool: TOOL_NAME,
      session_id: resolveDerivedSessionId(sessionId) ?? deriveSessionId(""),
      event_type: eventType,
      metadata: sanitizeMetricValue(metadata),
    }
    if (dispatchMetric(event, getMetricsDir()) === "fallback") {
      const line = JSON.stringify(event) + "\n"
      const marker = join(getMetricsDir(), `.events-writer.${process.pid}.${randomUUID()}`)
      writeFileSync(marker, "", { flag: "wx", mode: 0o600 })
      try {
        appendFileSync(getMetricsFile(), line, { mode: 0o600 })
      } finally {
        rmSync(marker, { force: true })
      }
    }
  } catch {
    // Silently ignore — never block the agent
  }
}

/**
 * Set the current session ID and persist start timestamp
 */
export function setSessionId(sessionId: string): void {
  if (!isMetricsEnabled()) return

  metricsSessionId = deriveSessionId(sessionId)
  const sessionStartTs = Date.now()
  sessionStartTsBySessionId.set(metricsSessionId, sessionStartTs)

  try {
    ensureMetricsDir()
    const dir = getMetricsDir()
    const stateFile = join(dir, `.current_session_${TOOL_NAME}`)
    writeFileSync(stateFile, metricsSessionId, { mode: 0o600 })

    const tsFile = join(dir, `.session_start_ts_${metricsSessionId}`)
    writeFileSync(tsFile, String(Math.floor(sessionStartTs / 1000)), { mode: 0o600 })
  } catch {
    // Silently ignore
  }
}

// ============================================================================
// High-level metric emitters (one per hook type)
// ============================================================================

/**
 * Emit session_start metric
 */
export function metricsOnSessionStart(
  cwd: string,
  projectType = "unknown",
  sessionHint?: string,
  transcriptPath?: string
): void {
  if (!isMetricsEnabled()) return

  setSessionId(sessionHint ?? "")

  const transcriptHash = transcriptPath ? deriveSessionId(transcriptPath) : ""

  emitMetric("session_start", {
    cwd,
    project_type: projectType,
    transcript_hash: transcriptHash,
  })
}

/**
 * Emit session_stop metric
 */
export function metricsOnSessionStop(stopReason = "unknown", sessionHint?: string): void {
  if (!isMetricsEnabled()) return

  let durationSeconds = 0
  const resolvedSessionId = resolveDerivedSessionId(sessionHint)

  if (resolvedSessionId) {
    const sessionStartTs = sessionStartTsBySessionId.get(resolvedSessionId)
    if (sessionStartTs) {
      durationSeconds = Math.floor((Date.now() - sessionStartTs) / 1000)
    } else {
    // Try to read from persisted timestamp file
      try {
        const tsFile = join(getMetricsDir(), `.session_start_ts_${resolvedSessionId}`)
        if (existsSync(tsFile)) {
          const startTs = parseInt(readFileSync(tsFile, "utf-8").trim(), 10)
          durationSeconds = Math.floor(Date.now() / 1000) - startTs
        }
      } catch {
        // Silently ignore
      }
    }
  }

  emitMetric("session_stop", {
    stop_reason: stopReason,
    duration_seconds: durationSeconds,
  }, sessionHint)

  if (resolvedSessionId && (stopReason === "deleted" || stopReason === "error")) {
    sessionStartTsBySessionId.delete(resolvedSessionId)
    testFailCounts.delete(resolvedSessionId)
    if (metricsSessionId === resolvedSessionId) metricsSessionId = null
  }
}

/**
 * Emit session_error metric (OpenCode-specific — no Claude Code equivalent)
 */
export function metricsOnSessionError(error: string, context?: Record<string, unknown>, sessionHint?: string): void {
  if (!isMetricsEnabled()) return

  emitMetric("session_error", {
    error: truncateStr(sanitizeMetricString(error), 500),
    ...context,
  }, sessionHint)
}

/**
 * Emit tool_failure metric
 */
export function metricsOnToolFailure(
  toolName: string,
  error: string,
  command?: string,
  details: ToolFailureDetails = {},
  sessionHint?: string
): void {
  if (!isMetricsEnabled()) return

  const failure: Record<string, unknown> = {
    error: truncateStr(sanitizeMetricString(error), 500),
  }
  const exitCode = normalizeExitCode(details.exitCode)
  if (command) failure.command = truncateStr(sanitizeMetricString(command), 300)
  if (exitCode !== undefined) failure.exit_code = exitCode
  if (details.stderrText) failure.stderr_snippet = truncateStr(sanitizeMetricString(details.stderrText), 500)
  if (details.stdoutText) failure.stdout_snippet = truncateStr(sanitizeMetricString(details.stdoutText), 500)
  if (details.turnId) failure.turn_id = sanitizeMetricString(details.turnId)
  if (details.toolUseId) failure.tool_use_id = sanitizeMetricString(details.toolUseId)

  const toolFailure: Record<string, unknown> = { tool_name: toolName, ...failure }
  if (details.filePath) toolFailure.file_path = truncateStr(sanitizeMetricString(details.filePath), 300)
  emitMetric("tool_failure", toolFailure, sessionHint)

  // For Bash tool failures, also emit command_failure
  if (toolName.toLowerCase() === "bash" && command) {
    emitMetric("command_failure", failure, sessionHint)
  }
}

/**
 * Emit permission_denied metric
 */
export function metricsOnPermissionDenied(toolName: string, sessionHint?: string): void {
  if (!isMetricsEnabled()) return

  emitMetric("permission_denied", {
    tool_name: toolName,
  }, sessionHint)
}

/**
 * Emit permission_granted metric (OpenCode-specific — tracks grants, not just denials)
 */
export function metricsOnPermissionGranted(toolName: string, sessionHint?: string): void {
  if (!isMetricsEnabled()) return

  emitMetric("permission_granted", {
    tool_name: toolName,
  }, sessionHint)
}

/**
 * Emit clarifying_question metric for vague prompts
 */
export function metricsOnClarifyingQuestion(promptText: string, sessionHint?: string): void {
  if (!isMetricsEnabled()) return

  emitMetric("clarifying_question", {
    prompt_snippet: truncateStr(sanitizeMetricString(promptText), 100),
    is_vague: true,
  }, sessionHint)
}

/**
 * Emit context_compression metric
 */
export function metricsOnContextCompression(trigger: string, transcriptLines?: number, sessionHint?: string): void {
  if (!isMetricsEnabled()) return

  emitMetric("context_compression", {
    trigger,
    transcript_lines: transcriptLines ?? 0,
  }, sessionHint)

  // Invalidate cost cursor so next stop does a full rescan
  const resolvedSessionId = resolveDerivedSessionId(sessionHint)
  if (resolvedSessionId) {
    try {
      const cursorFile = join(getMetricsDir(), `.cost_cursor_${resolvedSessionId}`)
      if (existsSync(cursorFile)) {
        unlinkSync(cursorFile)
      }
    } catch {
      // Silently ignore
    }
  }
}

/**
 * Report test failure loops and their first subsequent pass.
 */
export function metricsOnTestResult(
  passed: boolean,
  testCommand: string,
  filePath: string,
  sessionHint?: string
): void {
  if (!isMetricsEnabled()) return

  const counterKey = resolveDerivedSessionId(sessionHint) ?? "global"
  const previousCount = testFailCounts.get(counterKey) ?? 0
  const failCount = passed ? previousCount : previousCount + 1

  if (passed) {
    testFailCounts.delete(counterKey)
  } else {
    testFailCounts.set(counterKey, failCount)
  }

  if (failCount < 3) return
  if (passed) {
    emitMetric("test_recovered", { failure_count: failCount }, sessionHint)
  } else {
    emitMetric("test_failure_loop", {
      test_command: truncateStr(sanitizeMetricString(testCommand), 300),
      failure_count: failCount,
      file_path: filePath,
    }, sessionHint)
  }
}

/**
 * Emit file_edited metric (OpenCode-specific — tracks all file edits)
 */
export function metricsOnFileEdited(filePath: string, linesChanged?: number, sessionHint?: string): void {
  if (!isMetricsEnabled()) return

  emitMetric("file_edited", {
    file_path: filePath,
    lines_changed: linesChanged ?? 0,
  }, sessionHint)
}
