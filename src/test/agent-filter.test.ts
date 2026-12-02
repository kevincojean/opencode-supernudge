import { test } from "node:test"
import assert from "node:assert/strict"
import { isAgentIncluded } from "../main/agent-filter.ts"

test("given included list with star, when any agent name or none, then agent is included", () => {
  assert.equal(isAgentIncluded(["*"], "build"), true)
  assert.equal(isAgentIncluded(["*"], undefined), true)
})

test("given empty included list, when any agent, then agent is not included", () => {
  assert.equal(isAgentIncluded([], "build"), false)
  assert.equal(isAgentIncluded([], undefined), false)
})

test("given included list with exact name, when same name, then included and when different case, then not included", () => {
  assert.equal(isAgentIncluded(["build"], "build"), true)
  assert.equal(isAgentIncluded(["build"], "Build"), false)
  assert.equal(isAgentIncluded(["build"], "plan"), false)
})

test("given included list with exact name, when agent undefined, then not included", () => {
  assert.equal(isAgentIncluded(["build"], undefined), false)
})

test("given included list with star among names, when any agent, then included", () => {
  assert.equal(isAgentIncluded(["plan", "*"], "build"), true)
})

test("given included list with glob, when agent matches the glob only, then not included (no globbing)", () => {
  assert.equal(isAgentIncluded(["bu*"], "build"), false)
})
