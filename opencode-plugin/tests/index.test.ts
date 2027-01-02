import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { AgentSmithPlugin } from "../src/index.js"
import { deriveSessionId, resetMetricsState } from "../src/lib/metrics.js"
import { findTestForFile } from "../src/lib/test-runner.js"

type MetricEvent = {
  session_id: string
  event_type: string
  metadata: Record<string, unknown>
}

type ShellCall = {
  expressions: unknown[]
  nothrow: boolean
}

function readEvents(metricsFile: string): MetricEvent[] {
  if (!existsSync(metricsFile)) {
    return []
  }

  return readFileSync(metricsFile, "utf-8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as MetricEvent)
}

function createShellStub(exitCode: number): { $: any; calls: ShellCall[] } {
  const calls: ShellCall[] = []

  const makeShell = (useNothrow = false): any => {
    const shell = ((_: TemplateStringsArray, ...expressions: unknown[]) => {
      calls.push({ expressions, nothrow: useNothrow })

      const output = {
        exitCode,
        stdout: Buffer.from(""),
        stderr: Buffer.from(""),
        text: () => "",
        json: () => ({}),
        arrayBuffer: () => new ArrayBuffer(0),
        bytes: () => new Uint8Array(),
        blob: () => new Blob(),
      }

      const promise = Promise.resolve(output) as Promise<typeof output> & {
        stdin: WritableStream
        quiet(): typeof promise
        nothrow(): typeof promise
        throws(_shouldThrow: boolean): typeof promise
        cwd(_cwd: string): typeof promise
        env(_env: Record<string, string> | undefined): typeof promise
      }

      promise.stdin = new WritableStream()
      promise.quiet = () => promise
      promise.nothrow = () => promise
      promise.throws = () => promise
      promise.cwd = () => promise
      promise.env = () => promise
      return promise
    }) as any

    shell.nothrow = () => makeShell(true)
    shell.throws = () => shell
    shell.cwd = () => shell
    shell.env = () => shell
    shell.escape = (input: string) => input
    shell.braces = () => []

    return shell
  }

  return { $: makeShell(), calls }
}

async function createPluginHarness(directory: string, shellExitCode = 0) {
  const logs: unknown[] = []
  const shell = createShellStub(shellExitCode)

  const hooks = await AgentSmithPlugin({
    project: { id: "plugin-test" } as any,
    client: {
      app: {
        log: async (entry: unknown) => {
          logs.push(entry)
        },
      },
    } as any,
    $: shell.$,
    directory,
    worktree: directory,
    serverUrl: new URL("http://localhost"),
  })

  return { hooks, logs, shellCalls: shell.calls }
}

describe("AgentSmithPlugin", () => {
  let tempDir: string
  let metricsDir: string
  let metricsFile: string
  let originalEnv: NodeJS.ProcessEnv

  beforeEach(() => {
    originalEnv = { ...process.env }
    resetMetricsState()

    tempDir = mkdtempSync(join(tmpdir(), "agent-smith-opencode-plugin-"))
    metricsDir = join(tempDir, "metrics")
    metricsFile = join(metricsDir, "events.jsonl")

    process.env.METRICS_DIR = metricsDir
    process.env.AGENT_METRICS_ENABLED = "1"
  })

  afterEach(() => {
    process.env = originalEnv
    resetMetricsState()

    try {
      rmSync(tempDir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup errors
    }
  })

  test("session.created still logs the start without creating metrics state when disabled", async () => {
    process.env.AGENT_METRICS_ENABLED = "0"
    const { hooks, logs } = await createPluginHarness(tempDir)
    expect(existsSync(metricsDir)).toBe(false)

    await hooks.event?.({
      event: { type: "session.created", properties: { info: { id: "disabled-session" } } },
    })

    expect(logs).toContainEqual(expect.objectContaining({
      body: expect.objectContaining({ message: "Session started" }),
    }))
    expect(existsSync(metricsDir)).toBe(false)
  })

  test("tool attempts retain the invoking session without recording inputs", async () => {
    const { hooks } = await createPluginHarness(tempDir)
    await hooks["tool.execute.before"]?.(
      { tool: "bash", sessionID: "active", callID: "private" },
      { args: { command: "secret" } },
    )
    expect(readEvents(metricsFile)).toMatchObject([
      { session_id: deriveSessionId("active"), event_type: "tool_attempt", metadata: { tool_name: "bash" } },
    ])
    expect(readFileSync(metricsFile, "utf8")).not.toMatch(/secret|private/)
  })

  test("injects context at compaction start and records the compaction only on completion", async () => {
    const { hooks } = await createPluginHarness(tempDir)
    const sessionID = "compaction-session"
    const output = { context: [] as string[] }
    await hooks["experimental.session.compacting"]?.({ sessionID }, output)
    expect(output.context[0]).toContain("Agent Smith Session Context")
    await hooks.event?.({ event: { type: "session.compacted", properties: { sessionID } } })
    const events = readEvents(metricsFile).filter((event) => event.event_type === "context_compression")
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ session_id: deriveSessionId(sessionID), metadata: { trigger: "auto" } })
  })

  test("records SDK session errors, stops the original session and clears pending state", async () => {
    const { hooks, logs } = await createPluginHarness(tempDir)
    const sessionID = "failed-session"
    await hooks["permission.ask"]?.({ id: "pending", type: "edit", sessionID }, { status: "ask" })
    await hooks.event?.({
      event: { type: "session.created", properties: { info: { id: "other-session" } } },
    })
    for (const [error, expected] of [
      [{ name: "UnknownError", data: { message: "service unavailable" } }, "service unavailable"],
      [{ name: "MessageOutputLengthError", data: { context: "omitted detail" } }, "MessageOutputLengthError"],
      ["legacy failure", "legacy failure"],
      [undefined, "unknown"],
      [{ message: "x".repeat(550) }, "x".repeat(500)],
    ] as const) {
      await hooks.event?.({ event: { type: "session.error", properties: { sessionID, error } } })
      const events = readEvents(metricsFile).slice(-2)
      expect(events).toMatchObject([
        { session_id: deriveSessionId(sessionID), event_type: "session_error", metadata: { error: expected } },
        { session_id: deriveSessionId(sessionID), event_type: "session_stop", metadata: { stop_reason: "error" } },
      ])
    }
    expect(JSON.stringify(logs)).not.toContain("omitted detail")
    const output = { context: [] as string[] }
    await hooks["experimental.session.compacting"]?.({ sessionID }, output)
    expect(output.context[0]).toContain("Permission requests tracked: 0 pending")
  })

  test("ignores indented Bash probes but records failed test commands with flags", async () => {
    const { hooks } = await createPluginHarness(tempDir)
    for (const command of [" \ttest -f missing", "  which missing", "bun test -t smoke"]) {
      await hooks["tool.execute.after"]?.(
        { tool: "bash", sessionID: "shell", args: { command } },
        { title: "bash", output: "", metadata: { exitCode: 1 } }
      )
    }
    expect(readEvents(metricsFile)).toMatchObject([
      { event_type: "tool_failure", metadata: { command: "bun test -t smoke" } },
      { event_type: "command_failure", metadata: { command: "bun test -t smoke" } },
    ])
  })

  test("preserves a single call ID on both records of a failed Bash invocation", async () => {
    const { hooks } = await createPluginHarness(tempDir)
    for (const [ids, expected] of [
      [{ callID: "native", toolUseId: "legacy" }, "native"],
      [{ toolUseId: "legacy" }, "legacy"],
      [{ callID: " " }, "metadata"],
    ] as const) {
      await hooks["tool.execute.after"]?.(
        { tool: "bash", sessionID: "shell", args: { command: "bun test" }, ...ids },
        { title: "bash", output: "", metadata: { exitCode: 1, tool_use_id: "metadata" } }
      )
      const events = readEvents(metricsFile).slice(-2)
      expect(events.map((event) => [event.event_type, event.metadata.tool_use_id])).toEqual([
        ["tool_failure", expected],
        ["command_failure", expected],
      ])
    }
  })

  test("only a confirmed retry of the same command in this run emits recovery", async () => {
    const { hooks } = await createPluginHarness(tempDir)
    const call = (callID: string, command = "bun test", workdir = "one", sessionID = "shell") =>
      ({ tool: "bash", sessionID, callID, args: { command, workdir } })
    const after = (exit?: number) => ({ title: "bash", output: "", metadata: { exit } })
    await hooks["tool.execute.after"]?.(call("failure"), after(1))
    await hooks["tool.execute.after"]?.(call("concurrent"), after(0))
    for (const input of [
      call("different", "ls"),
      call("other", "bun test", "two"),
      call("session", "bun test", "one", "other"),
      call("unknown"),
    ]) {
      await hooks["tool.execute.before"]?.(input, { args: input.args })
      await hooks["tool.execute.after"]?.(input, after(input.callID === "unknown" ? undefined : 0))
    }
    const retry = call("retry")
    await hooks["tool.execute.before"]?.(retry, { args: retry.args })
    await hooks["tool.execute.after"]?.(retry, after(0))
    await hooks["tool.execute.after"]?.(retry, after(0))
    const events = readEvents(metricsFile)
    expect(events.filter(event => event.event_type === "tool_success")).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({
      event_type: "tool_success",
      session_id: deriveSessionId("shell"),
      metadata: { tool_name: "bash", retry_of: "failure" },
    })
    expect(events.at(-2)?.metadata).toEqual({ tool_name: "bash", retry_of: "failure" })
    expect(JSON.stringify(events.slice(2))).not.toContain("bun test")
  })

  test("a late Bash result or a new turn cannot resolve a newer failure", async () => {
    const { hooks } = await createPluginHarness(tempDir)
    const input = (callID: string) => ({ tool: "bash", callID, sessionID: "shell", args: { command: "bun test" } })
    const before = (id: string) => hooks["tool.execute.before"]?.(input(id), { args: input(id).args })
    const after = (id: string, exit: string) => hooks["tool.execute.after"]?.(
      input(id), { title: "bash", output: "", metadata: { exit_code: exit } }
    )
    await after("first", "1")
    await before("late")
    await before("newer")
    await after("newer", "1")
    await after("late", "0")
    await before("pending")
    await hooks.event?.({ event: { type: "session.idle", properties: { sessionID: "shell" } } })
    await after("pending", "0")
    const events = readEvents(metricsFile)
    expect(events.filter(event => event.event_type === "tool_failure")).toHaveLength(2)
    expect(events.filter(event => event.event_type === "tool_success")).toHaveLength(0)
    expect(events.filter(event => event.event_type === "tool_attempt").at(-1)?.metadata.retry_of).toBe("newer")
  })

  test("tracks permission replies using permissionID and response", async () => {
    const { hooks } = await createPluginHarness(tempDir)

    await hooks.event?.({
      event: {
        type: "session.created",
        properties: { info: { id: "session-1" } },
      },
    })
    await hooks["permission.ask"]?.({ id: "perm-1", type: "edit", sessionID: "session-1" }, { status: "ask" })
    await hooks.event?.({
      event: {
        type: "permission.replied",
        properties: { sessionID: "session-1", permissionID: "perm-1", response: "always" },
      },
    })

    const permissionEvent = readEvents(metricsFile).find((event) => event.event_type === "permission_granted")
    expect(permissionEvent?.metadata.tool_name).toBe("edit")
  })

  test("tracks file.edited path from the file property", async () => {
    const { hooks } = await createPluginHarness(tempDir)
    const editedFile = join(tempDir, "src", "index.ts")

    await hooks.event?.({
      event: {
        type: "session.created",
        properties: { info: { id: "session-2" } },
      },
    })
    await hooks.event?.({
      event: {
        type: "file.edited",
        properties: { sessionID: "session-2", file: editedFile },
      },
    })

    const fileEditedEvent = readEvents(metricsFile).find((event) => event.event_type === "file_edited")
    expect(fileEditedEvent?.metadata.file_path).toBe(editedFile)
    expect(fileEditedEvent?.metadata.lines_changed).toBe(0)

    const output = { context: [] as string[] }
    await hooks["experimental.session.compacting"]?.({ sessionID: "session-2" }, output)
    expect(output.context[0]).toContain("Files edited: 1")
  })

  test("runs post-edit tests for apply_patch using patchText file paths", async () => {
    const srcDir = join(tempDir, "src")
    mkdirSync(srcDir, { recursive: true })

    const srcFile = join(srcDir, "widget.ts")
    const testFile = join(srcDir, "widget.test.ts")
    writeFileSync(srcFile, "export const widget = 1\n")
    writeFileSync(testFile, "import { test, expect } from \"bun:test\"\n")
    writeFileSync(join(tempDir, "package.json"), "{}\n")
    writeFileSync(join(tempDir, "vitest.config.ts"), "export default {}\n")

    const testInfo = findTestForFile(srcFile)
    expect(testInfo).not.toBeNull()

    const { hooks, shellCalls } = await createPluginHarness(tempDir, 1)
    await hooks.event?.({
      event: {
        type: "session.created",
        properties: { info: { id: "session-3" } },
      },
    })

    const patchText = `*** Begin Patch
*** Update File: ${srcFile}
@@
-export const widget = 1
+export const widget = 2
*** End Patch
`

    for (let index = 0; index < 3; index += 1) {
      await hooks["tool.execute.after"]?.(
        {
          tool: "apply_patch",
          sessionID: "session-3",
          callID: `call-${index}`,
          args: { patchText },
        },
        {
          title: "apply_patch",
          output: "",
          metadata: { exitCode: 0 },
        }
      )
    }

    const testLoopEvent = readEvents(metricsFile).find((event) => event.event_type === "test_failure_loop")
    expect(testLoopEvent?.metadata.file_path).toBe(srcFile)
    expect(testLoopEvent?.metadata.failure_count).toBe(3)

    expect(shellCalls).toHaveLength(3)
    for (const call of shellCalls) {
      expect(call.nothrow).toBe(true)
      expect(call.expressions[0]).toEqual(testInfo?.testCommand)
    }
  })

  test("tracks rejected permission replies as denied", async () => {
    const { hooks } = await createPluginHarness(tempDir)

    await hooks.event?.({
      event: {
        type: "session.created",
        properties: { info: { id: "session-4" } },
      },
    })
    await hooks["permission.ask"]?.({ id: "perm-2", type: "bash", sessionID: "session-4" }, { status: "ask" })
    await hooks.event?.({
      event: {
        type: "permission.replied",
        properties: { sessionID: "session-4", permissionID: "perm-2", response: "reject" },
      },
    })

    const permissionEvent = readEvents(metricsFile).find((event) => event.event_type === "permission_denied")
    expect(permissionEvent?.metadata.tool_name).toBe("bash")
  })

  test("keeps permission tracking and compaction state isolated per session", async () => {
    const { hooks } = await createPluginHarness(tempDir)
    const sessionA = "session-a"
    const sessionB = "session-b"
    const permissionId = "perm-collision"
    const editedFile = join(tempDir, "src", "isolated.ts")

    await hooks.event?.({
      event: {
        type: "session.created",
        properties: { info: { id: sessionA } },
      },
    })
    await hooks.event?.({
      event: {
        type: "session.created",
        properties: { info: { id: sessionB } },
      },
    })

    await hooks["permission.ask"]?.({ id: permissionId, type: "edit", sessionID: sessionA }, { status: "ask" })
    await hooks["permission.ask"]?.({ id: permissionId, type: "bash", sessionID: sessionB }, { status: "ask" })
    await hooks.event?.({
      event: {
        type: "file.edited",
        properties: { sessionID: sessionA, file: editedFile },
      },
    })
    await hooks.event?.({
      event: {
        type: "permission.replied",
        properties: { sessionID: sessionA, permissionID: permissionId, response: "always" },
      },
    })

    const permissionEvent = readEvents(metricsFile).find((event) => event.event_type === "permission_granted")
    expect(permissionEvent?.metadata.tool_name).toBe("edit")
    expect(permissionEvent?.session_id).toBe(deriveSessionId(sessionA))

    const outputA = { context: [] as string[] }
    const outputB = { context: [] as string[] }
    await hooks["experimental.session.compacting"]?.({ sessionID: sessionA }, outputA)
    await hooks["experimental.session.compacting"]?.({ sessionID: sessionB }, outputB)

    expect(outputA.context[0]).toContain("Files edited: 1")
    expect(outputA.context[0]).toContain("Permission requests tracked: 0 pending")
    expect(outputB.context[0]).toContain("Files edited: 0")
    expect(outputB.context[0]).toContain("Permission requests tracked: 1 pending")
  })

  test("keeps overlapping session test failures attributed to the originating session", async () => {
    const srcDir = join(tempDir, "src")
    mkdirSync(srcDir, { recursive: true })

    const srcFile = join(srcDir, "widget.ts")
    writeFileSync(srcFile, "export const widget = 1\n")
    writeFileSync(join(srcDir, "widget.test.ts"), "import { test, expect } from \"bun:test\"\n")
    writeFileSync(join(tempDir, "package.json"), "{}\n")
    writeFileSync(join(tempDir, "vitest.config.ts"), "export default {}\n")

    const { hooks } = await createPluginHarness(tempDir, 1)
    await hooks.event?.({
      event: {
        type: "session.created",
        properties: { info: { id: "session-primary" } },
      },
    })
    await hooks.event?.({
      event: {
        type: "session.created",
        properties: { info: { id: "session-secondary" } },
      },
    })

    const patchText = `*** Begin Patch
*** Update File: ${srcFile}
@@
-export const widget = 1
+export const widget = 2
*** End Patch
`

    for (let index = 0; index < 3; index += 1) {
      await hooks["tool.execute.after"]?.(
        {
          tool: "apply_patch",
          sessionID: "session-primary",
          callID: `call-primary-${index}`,
          args: { patchText },
        },
        {
          title: "apply_patch",
          output: "",
          metadata: { exitCode: 0 },
        }
      )
    }

    const testLoopEvent = readEvents(metricsFile).find((event) => event.event_type === "test_failure_loop")
    expect(testLoopEvent?.session_id).toBe(deriveSessionId("session-primary"))
    expect(testLoopEvent?.metadata.file_path).toBe(srcFile)
  })
})
