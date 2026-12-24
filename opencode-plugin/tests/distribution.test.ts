import { expect, test } from "bun:test"
import { $ } from "bun"
import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

test("the installed bundle discovers a post-edit test and preserves argument boundaries", async () => {
  const root = mkdtempSync(join(tmpdir(), "opencode distribution "))
  try {
    const pkg = join(import.meta.dir, "..")
    execFileSync(process.execPath, ["run", "build"], { cwd: pkg })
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
    rmSync(root, { recursive: true, force: true })
  }
})
