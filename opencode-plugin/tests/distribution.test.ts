import { beforeAll, expect, test } from "bun:test"
import { $ } from "bun"
import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const pkg = join(import.meta.dir, "..")

beforeAll(() => {
  execFileSync(process.execPath, ["run", "build"], { cwd: pkg })
})

test("the installed bundle discovers a post-edit test and preserves argument boundaries", async () => {
  const root = mkdtempSync(join(tmpdir(), "opencode distribution "))
  const env = { ...process.env }
  try {
    process.env.METRICS_DIR = join(root, "metrics")
    delete process.env.AGENT_SMITH_BLOOD_BIN
    const dist = join(root, "dist")
    cpSync(join(pkg, "dist"), dist, { recursive: true })
    const { default: plugin } = await import(pathToFileURL(join(dist, "index.js")).href)

    const directory = join(root, "test project")
    mkdirSync(directory)
    writeFileSync(join(directory, "package.json"), '{"devDependencies":{"vitest":"1"}}')
    const filePath = join(directory, "widget.ts")
    const target = join(directory, "widget.test.ts")
    writeFileSync(filePath, "")
    writeFileSync(target, "")
    const recorded = join(root, "args")
    writeFileSync(join(root, "npx"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$RECORDED"\n', { mode: 0o700 })
    const hooks = await plugin({
      client: { app: { log: async () => {} } },
      directory,
      worktree: directory,
      $: {
        nothrow: () => (strings: TemplateStringsArray, ...args: string[][]) =>
          $(strings, ...args).env({ PATH: root, RECORDED: recorded }).nothrow(),
      },
    })
    for (const input of [
      { tool: "edit", args: { filePath } },
      { tool: "edit", args: { filePath: "widget.ts" } },
      { tool: "apply_patch", args: { patchText: "*** Update File: widget.ts" } },
    ]) {
      await hooks["tool.execute.after"](
        { ...input, sessionID: "test", callID: "call" },
        { title: input.tool, output: "", metadata: { exitCode: 0 } }
      )
      expect(readFileSync(recorded, "utf8").trim().split("\n")).toEqual([
        "vitest", "run", target, "--reporter=verbose",
      ])
      rmSync(recorded)
    }
  } finally {
    process.env = env
    rmSync(root, { recursive: true, force: true })
  }
})

test("the local bundle discovers Blood, respects runtime selection and preserves the shared metrics path", async () => {
  // The module URL resolves symlinks (including macOS /var -> /private/var).
  const root = realpathSync(mkdtempSync(join(tmpdir(), "opencode runtime ")))
  const env = { ...process.env }
  try {
    process.env.HOME = root
    process.env.AGENT_METRICS_ENABLED = "1"
    delete process.env.AGENT_SMITH_RUNTIME
    delete process.env.AGENT_SMITH_BLOOD_BIN
    delete process.env.METRICS_DIR

    const metrics = join(root, ".config", "agent-smith")
    const events = join(metrics, "events.jsonl")
    const binary = join(root, "agent-smith-blood", "agent-smith")
    const override = join(root, "custom binary")
    mkdirSync(join(root, "agent-smith-blood"))
    for (const path of [binary, override]) {
      writeFileSync(path, `#!/bin/sh
printf '%s\\n' "$0" "$@" > "$METRICS_DIR/args"
cat > "$METRICS_DIR/metadata"
`, { mode: 0o700 })
    }

    async function emitFrom(pluginDir: string) {
      const dist = join(pluginDir, "dist")
      cpSync(join(pkg, "dist"), dist, { recursive: true })
      const { default: plugin } = await import(pathToFileURL(join(dist, "index.js")).href)
      const hooks = await plugin({ directory: root, client: { app: { log: async () => {} } } })
      await hooks.event({ event: { type: "session.created", properties: { info: { id: "fixture" } } } })
    }

    const local = join(root, "opencode-plugin")
    await emitFrom(local)
    const args = readFileSync(join(metrics, "args"), "utf8").trim().split("\n")
    expect(args.slice(0, 5)).toEqual([binary, "emit", "session_start", "--tool", "opencode"])
    expect(args).toContain("--metadata-stdin")
    expect(JSON.parse(readFileSync(join(metrics, "metadata"), "utf8")).cwd).toBe(root)
    expect(args).not.toContain(root)

    process.env.AGENT_SMITH_RUNTIME = "blood"
    process.env.AGENT_SMITH_BLOOD_BIN = override
    await emitFrom(local)
    expect(readFileSync(join(metrics, "args"), "utf8").split("\n")[0]).toBe(override)

    process.env.AGENT_SMITH_BLOOD_BIN = "relative binary"
    await emitFrom(local)
    expect(readFileSync(join(metrics, "args"), "utf8").split("\n")[0]).toBe(override)

    // A child may fail after appending. Never run the fallback for this event.
    writeFileSync(override, "#!/bin/sh\nexit 7\n")
    process.env.AGENT_SMITH_BLOOD_BIN = override
    await emitFrom(local)
    process.env.AGENT_SMITH_RUNTIME = "typescript"
    await emitFrom(local)
    delete process.env.AGENT_SMITH_RUNTIME
    delete process.env.AGENT_SMITH_BLOOD_BIN
    await emitFrom(join(root, "node_modules", "agent-smith-opencode"))
    rmSync(binary)
    await emitFrom(local)
    const lines = readFileSync(events, "utf8").trim().split("\n")
    expect(lines.map(line => JSON.parse(line).event_type)).toEqual(Array(4).fill("session_start"))
  } finally {
    process.env = env
    rmSync(root, { recursive: true, force: true })
  }
})
