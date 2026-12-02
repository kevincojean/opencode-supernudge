import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import type { PluginInput } from "@opencode-ai/plugin"
import type { Project, UserMessage, TextPart } from "@opencode-ai/sdk"

function mkTmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "supernudge-agents-"))
}

function writeFile(dir: string, name: string, content: string): string {
  const p = path.join(dir, name)
  fs.writeFileSync(p, content, "utf-8")
  return p
}

function writeGlobalConfig(obj: Record<string, unknown>): string {
  const dir = mkTmp()
  return writeFile(dir, "supernudge-configuration.jsonc", JSON.stringify(obj, null, 2))
}

type ToastCall = { body: { message: string; variant: string } }

function stubInput(toasts: ToastCall[] = []): PluginInput {
  return {
    client: {
      tui: { showToast: (call: ToastCall) => { toasts.push(call) } },
    } as unknown as PluginInput["client"],
    project: {} as Project,
    directory: "/tmp",
    worktree: "/tmp",
    experimental_workspace: { register() {} },
    serverUrl: new URL("http://localhost:0"),
    $: {} as unknown as PluginInput["$"],
  }
}

function userMessage(agent: string, sessionID = "s1"): UserMessage {
  return {
    id: "m1",
    sessionID,
    role: "user",
    time: { created: 0 },
    agent,
    model: { providerID: "test", modelID: "test" },
  }
}

async function loadPlugin(): Promise<typeof import("../main/index.ts")["default"]> {
  const mod = await import("../main/index.ts")
  return mod.default
}

function hasNudge(parts: { type: string; text?: string }[]): boolean {
  return parts.some(p => p.type === "text" && (p.text ?? "").includes("NUDGE"))
}

function promptFile(): string {
  return writeFile(mkTmp(), "nudge.txt", "NUDGE")
}

async function sendAs(agent: string, configPath: string, toasts: ToastCall[] = []) {
  const hooks = await (await loadPlugin())(stubInput(toasts), { configPath })
  const out = {
    message: userMessage(agent),
    parts: [{ type: "text", text: "hello there" } as TextPart],
  }
  await hooks["chat.message"]!({ sessionID: "s1", agent }, out)
  return out.parts
}

test("given no agents.included key, when chat.message fires for any agent, then nudge is injected", async () => {
  const configPath = writeGlobalConfig({ prompts: [promptFile()] })
  const parts = await sendAs("build", configPath)
  assert.ok(hasNudge(parts), "default must affect every agent")
})

test("given agents.included with another agent, when chat.message fires for build, then nudge is not injected", async () => {
  const configPath = writeGlobalConfig({ prompts: [promptFile()], "agents.included": ["plan"] })
  const parts = await sendAs("build", configPath)
  assert.ok(!hasNudge(parts), "build is excluded, no nudge expected")
})

test("given agents.included with the agent, when chat.message fires for it, then nudge is injected", async () => {
  const configPath = writeGlobalConfig({ prompts: [promptFile()], "agents.included": ["build"] })
  const parts = await sendAs("build", configPath)
  assert.ok(hasNudge(parts), "build is included, nudge expected")
})

test("given agents.included is a string not an array, when chat.message fires, then default applies and one toast is shown", async () => {
  const configPath = writeGlobalConfig({ prompts: [promptFile()], "agents.included": "plan" })
  const toasts: ToastCall[] = []
  const hooks = await (await loadPlugin())(stubInput(toasts), { configPath })
  for (let i = 0; i < 2; i++) {
    const out = { message: userMessage("build"), parts: [{ type: "text", text: "hello there" } as TextPart] }
    await hooks["chat.message"]!({ sessionID: "s1", agent: "build" }, out)
    assert.ok(hasNudge(out.parts), "invalid value falls back to [\"*\"], nudge expected")
  }
  assert.equal(toasts.length, 1, "invalid value must toast once, not on every hook call")
  assert.equal(toasts[0].body.variant, "error")
})

test("given agents.included set in a project-local config, when global config has no key, then local value is ignored", async () => {
  const localDir = mkTmp()
  const localPath = writeFile(localDir, "local.jsonc", JSON.stringify({ "agents.included": ["plan"] }))
  const configPath = writeGlobalConfig({
    prompts: [promptFile()],
    "currentWorkingDirectory.configFilePath": localPath,
  })
  const parts = await sendAs("build", configPath)
  assert.ok(hasNudge(parts), "local config must not override agents.included")
})

function subagentMessages(agent: string): { info: UserMessage; parts: TextPart[] }[] {
  return [
    {
      info: userMessage(agent, "sub1"),
      parts: [{ type: "text", text: "explore the repo please" } as TextPart],
    },
  ]
}

test("given agents.included without the subagent agent, when messages.transform fires, then no nudge is injected into its last text part", async () => {
  const configPath = writeGlobalConfig({ prompts: [promptFile()], "agents.included": ["plan"] })
  const hooks = await (await loadPlugin())(stubInput(), { configPath })
  const output = { messages: subagentMessages("explore") }
  await hooks["experimental.text.complete"]!({ sessionID: "sub1", messageID: "m1", partID: "p1" }, {} as never)
  await hooks["experimental.chat.messages.transform"]!({}, output)
  const last = output.messages[0].parts[0] as TextPart
  assert.ok(!last.text.includes("NUDGE"), "explore is excluded, no nudge expected")
})

test("given agents.included with the subagent agent, when messages.transform fires, then nudge is injected", async () => {
  const configPath = writeGlobalConfig({ prompts: [promptFile()], "agents.included": ["explore"] })
  const hooks = await (await loadPlugin())(stubInput(), { configPath })
  const output = { messages: subagentMessages("explore") }
  await hooks["experimental.text.complete"]!({ sessionID: "sub1", messageID: "m1", partID: "p1" }, {} as never)
  await hooks["experimental.chat.messages.transform"]!({}, output)
  const last = output.messages[0].parts[0] as TextPart
  assert.ok(last.text.includes("NUDGE"), "explore is included, nudge expected")
})

test("given agents.included excludes the primary agent, when compaction fires for its session, then no context nudge is added", async () => {
  const configPath = writeGlobalConfig({ prompts: [promptFile()], "agents.included": ["plan"] })
  const hooks = await (await loadPlugin())(stubInput(), { configPath })
  await hooks["chat.message"]!(
    { sessionID: "s1", agent: "build" },
    { message: userMessage("build"), parts: [{ type: "text", text: "hello there" } as TextPart] },
  )
  const compaction = { context: [] as string[] }
  await hooks["experimental.session.compacting"]!({ sessionID: "s1" }, compaction)
  assert.equal(compaction.context.length, 0, "build is excluded, no context nudge expected")
})

test("given agents.included with the primary agent, when compaction fires for its session, then context nudge is added", async () => {
  const configPath = writeGlobalConfig({ prompts: [promptFile()], "agents.included": ["build"] })
  const hooks = await (await loadPlugin())(stubInput(), { configPath })
  await hooks["chat.message"]!(
    { sessionID: "s1", agent: "build" },
    { message: userMessage("build"), parts: [{ type: "text", text: "hello there" } as TextPart] },
  )
  const compaction = { context: [] as string[] }
  await hooks["experimental.session.compacting"]!({ sessionID: "s1" }, compaction)
  assert.ok(compaction.context.some(c => c.includes("NUDGE")), "build is included, context nudge expected")
})
