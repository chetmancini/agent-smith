/**
 * Tests for vague-prompt.ts
 * Validates vague prompt detection patterns
 */

import { describe, test, expect } from "bun:test"
import { isVaguePrompt, getClarificationNote } from "../src/lib/vague-prompt.js"

describe("vague-prompt", () => {
  test.each([
    "fix it",
    "fix this",
    "fix that",
    "fix the bug",
    "fix the issue",
    "fix the problem",
    "fix the error",
    "make it work",
    "get it working",
    "make it faster",
    "make it better",
    "clean up",
    "cleanup the code",
    "improve it",
    "improve this",
    "update it",
    "refactor it",
    "refactor the code",
    "rewrite it",
    "optimize it",
    "help",
    "help me",
    "do it",
    "undo that",
    "add it",
    "remove it",
    "delete this",
    "make this better",
    "make that work",
    "debug it",
    "test this",
    "check it",
    "review this",
    "run it",
    "continue",
    "go ahead",
    "proceed",
    "keep going",
    "try again",
    "retry",
    "redo",
    "fix something",
    "update things",
    "refactor code",
    "FIX IT",
    "Fix It",
    "fix it.",
    "  fix it  ",
  ])("flags %j as vague", (prompt) => {
    expect(isVaguePrompt(prompt)).toBe(true)
  })

  test.each([
    "fix /src/index.ts",
    "update this ```const x = 1```",
    "fix the foo.ts file",
    "update bar.js",
    "refactor main.py",
    "improve server.go",
    "optimize lib.rs",
    "fix app.rb",
    "check $PATH variable",
    "fetch https://example.com",
    "Please refactor the authentication middleware to use JWT tokens instead of session cookies",
    "fix the getUserById function in the auth module",
    "fix the TypeError: Cannot read property of undefined",
    "",
    "   ",
    "fix the thing that is broken right now please",
    "this is a very long prompt with more than ten words so it should not be vague",
  ])("accepts %j", (prompt) => {
    expect(isVaguePrompt(prompt)).toBe(false)
  })

  describe("getClarificationNote", () => {
    test("returns a system note string", () => {
      const note = getClarificationNote()
      expect(note).toContain("[System note:")
      expect(note).toContain("clarifying question")
    })

    test("mentions asking about target or behavior", () => {
      const note = getClarificationNote()
      expect(note).toContain("target file")
      expect(note).toContain("behavior")
    })
  })
})
