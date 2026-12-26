/**
 * Test runner utility for agent-smith.
 * Use native discovery when available, or the packaged source helper.
 */

import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { nativeBinary } from "./native.js"

export interface TestResult {
  found: boolean
  testFile?: string
  testCommand?: string
  passed?: boolean
  output?: string
}

interface SharedTestTarget {
  found?: boolean
  test_file?: string
  test_command?: string[]
}

// Source tests use the repo helper. The package ships a copy beside dist/index.js.
const sharedHelperPath = fileURLToPath(new URL(
  import.meta.url.endsWith(".ts") ? "../../../scripts/find-test-target.sh" : "./find-test-target.sh",
  import.meta.url,
))

/**
 * Find the test file and command for a given source file
 */
export function findTestForFile(filePath: string, directory = dirname(resolve(filePath))): { testFile: string; testCommand: string[] } | null {
  if (!existsSync(filePath)) return null

  try {
    const binary = nativeBinary()
    const raw = binary
      ? execFileSync(binary, ["hook", "test-target", "--tool", "opencode"], {
          cwd: directory,
          input: JSON.stringify({ filePath: resolve(filePath) }),
          encoding: "utf-8",
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 3000,
        })
      : execFileSync("bash", [sharedHelperPath, filePath], { encoding: "utf-8" })
    if (!raw) return null

    const result = JSON.parse(raw) as SharedTestTarget
    if (!result.found || !result.test_file || !Array.isArray(result.test_command) || result.test_command.length === 0) {
      return null
    }

    return {
      testFile: result.test_file,
      testCommand: result.test_command,
    }
  } catch {
    return null
  }
}

/**
 * Run tests for a file and return the result
 */
export async function runTestsForFile(
  filePath: string,
  $: (cmd: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>
): Promise<TestResult> {
  const testInfo = findTestForFile(filePath)

  if (!testInfo) {
    return { found: false }
  }

  const { testFile, testCommand } = testInfo
  const cmdString = testCommand.join(" ")

  try {
    const result = await $(cmdString)
    const passed = result.exitCode === 0

    return {
      found: true,
      testFile,
      testCommand: cmdString,
      passed,
      output: passed ? result.stdout : result.stderr || result.stdout,
    }
  } catch (error) {
    return {
      found: true,
      testFile,
      testCommand: cmdString,
      passed: false,
      output: error instanceof Error ? error.message : String(error),
    }
  }
}
