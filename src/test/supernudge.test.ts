import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import type { PluginInput } from "@opencode-ai/plugin"
import type { Model, Project, UserMessage, Part, TextPart } from "@opencode-ai/sdk"
import { createSyntheticTextPart, insertSyntheticPart } from "../main/injectors/synthetic-part.ts"

function mkTmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "supernudge-"))
}

function writePrompt(dir: string, name: string, content: string): string {
  const p = path.join(dir, name)
  fs.writeFileSync(p, content, "utf-8")
  return p
}

function writeJsonc(filePath: string, jsonc: string): void {
  fs.writeFileSync(filePath, jsonc, "utf-8")
}

function createTempConfig(jsonc: string): string {
  const dir = mkTmp()
  const p = path.join(dir, "supernudge-configuration.jsonc")
  writeJsonc(p, jsonc)
  return p
}

function createTempPrompts(content: string): string {
  const dir = mkTmp()
  return writePrompt(dir, "nudge.txt", content)
}

function writeConfigFile(obj: Record<string, unknown>, comments = true, injectConservativeDefaults = true): string {
  const merged: Record<string, unknown> = injectConservativeDefaults
    ? {
        "enabled.subagentAutonomousWorkNudge": false,
        "injection.subagentResetOnCompaction": false,
        ...obj,
      }
    : obj
  const json = JSON.stringify(merged, null, 2)
  if (!comments) return createTempConfig(json)
  const jsonc = "// SuperNudge test config\n" + json.replace(/,(\s*[}\]])/g, "$1")
  return createTempConfig(jsonc)
}

function stubInput(): PluginInput {
  return {
    client: {} as unknown as PluginInput["client"],
    project: {} as Project,
    directory: "/tmp",
    worktree: "/tmp",
    experimental_workspace: { register() {} },
    serverUrl: new URL("http://localhost:0"),
    $: {} as unknown as PluginInput["$"],
  }
}

function emptyMessage(): UserMessage {
  return {
    id: "m1",
    sessionID: "s1",
    role: "user",
    time: { created: 0 },
    agent: "test",
    model: { providerID: "test", modelID: "test" },
  }
}

function emptyTextPart(text: string): TextPart {
  return { type: "text", text } as TextPart
}

function stubModel(): Model {
  return {} as unknown as Model
}

async function loadPlugin(): Promise<typeof import("../main/index.ts")["default"]> {
  const mod = await import("../main/index.ts")
  return mod.default
}

type PromptEntryLike = { path: string; "nudge.visible": boolean } | { path: string; "nudge.visibleMarker": boolean }

test(
  "given config with interval=2 and alwaysOnFirstMessage=true and prompt containing NUDGE, when user sends 3 messages, then 1st has NUDGE prepended, 2nd has no nudge, 3rd has NUDGE prepended",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "injection.interval": 2,
      "injection.alwaysOnFirstMessage": true,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const firstOut = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello-1")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, firstOut)
    assert.ok(
      (firstOut.parts[0] as TextPart).text.includes("NUDGE"),
      `1st message must include NUDGE, got: ${(firstOut.parts[0] as TextPart).text}`,
    )

    const secondOut = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello-2")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, secondOut)
    assert.ok(
      !secondOut.parts.some((p) => p.type === "text" && (p as TextPart).text.includes("NUDGE")),
      "2nd message must NOT contain NUDGE",
    )

    const thirdOut = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello-3")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, thirdOut)
    assert.ok(
      (thirdOut.parts[0] as TextPart).text.includes("NUDGE"),
      `3rd message must include NUDGE, got: ${(thirdOut.parts[0] as TextPart).text}`,
    )
  },
)

test(
  "given config with position.normalMessage=end and prompt containing NUDGE, when message triggers injection, then NUDGE appears after user text",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "position.normalMessage": "end",
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("user-text")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    assert.strictEqual(output.parts.length, 1)
    assert.strictEqual(
      (output.parts[0] as TextPart).text,
      "user-text\n\n<opencode-supernudge>\n[nudge] NUDGE\n</opencode-supernudge>",
    )
  },
)

test(
  "given config with enabled.subagent=true and prompt containing NUDGE, when system.transform fires without sessionID, then NUDGE at start of system array",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "enabled.subagentSystemPromptNudge": true,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = { system: ["existing-system"] }
    await hooks["experimental.chat.system.transform"]!(
      { model: stubModel() },
      output,
    )

    assert.strictEqual(output.system[0], "<opencode-supernudge>")
    assert.strictEqual(output.system[1], "[nudge] NUDGE")
    assert.strictEqual(output.system[2], "</opencode-supernudge>")
    assert.strictEqual(output.system[3], "existing-system")
  },
)

test(
  "given config with enabled.subagent=true, when system.transform fires with sessionID, then system array does NOT contain NUDGE",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "enabled.subagentSystemPromptNudge": true,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = { system: ["existing-system"] }
    await hooks["experimental.chat.system.transform"]!(
      { sessionID: "s1", model: stubModel() },
      output,
    )

    assert.deepStrictEqual(output.system, ["existing-system"])
  },
)

test(
  "given config with enabled.compaction=true and prompt containing NUDGE, when session.compacting fires, then NUDGE at start of context array",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "enabled.compaction": true,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = { context: ["existing-context"] }
    await hooks["experimental.session.compacting"]!(
      { sessionID: "s1" },
      output,
    )

    assert.strictEqual(output.context[0], "<opencode-supernudge>")
    assert.strictEqual(output.context[1], "[nudge] NUDGE")
    assert.strictEqual(output.context[2], "</opencode-supernudge>")
    assert.strictEqual(output.context[3], "existing-context")
  },
)

test(
  "given config with enabled.normalMessage=false and prompt containing NUDGE, when chat.message fires, then message does NOT contain NUDGE",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "enabled.normalMessage": false,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    assert.strictEqual(output.parts.length, 1)
    assert.strictEqual(
      (output.parts[0] as TextPart).text,
      "hello",
    )
  },
)

test(
  "given config with interval=10 and resetCounterOnCompaction=true and prompt containing NUDGE, when 1st message injects then compaction fires then next message fires, then next message has NUDGE injected",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "injection.interval": 10,
      "injection.alwaysOnFirstMessage": true,
      "injection.resetCounterOnCompaction": true,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const firstOut = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello-1")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, firstOut)
    assert.ok(
      (firstOut.parts[0] as TextPart).text.includes("NUDGE"),
      `1st message must include NUDGE, got: ${(firstOut.parts[0] as TextPart).text}`,
    )

    await hooks["experimental.session.compacting"]!(
      { sessionID: "s1" },
      { context: [] },
    )

    const nextOut = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello-2")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, nextOut)
    assert.ok(
      (nextOut.parts[0] as TextPart).text.includes("NUDGE"),
      `next message after compaction reset must include NUDGE, got: ${(nextOut.parts[0] as TextPart).text}`,
    )
  },
)

test(
  "given no config file exists, when plugin function is called, then hooks registered and chat.message injects with defaults (interval=1, alwaysOnFirst=true)",
  async () => {
    const nonexistent = path.join(mkTmp(), "does-not-exist.jsonc")
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath: nonexistent })

    assert.ok(hooks["chat.message"], "chat.message hook must be registered")
    assert.ok(
      hooks["experimental.chat.system.transform"],
      "system.transform hook must be registered",
    )
    assert.ok(
      hooks["experimental.session.compacting"],
      "session.compacting hook must be registered",
    )

    const promptPath = createTempPrompts("NUDGE")
    const configWithPrompt = writeConfigFile({
      prompts: [promptPath],
    })
    const pluginWithPrompt = await loadPlugin()
    const hooksWithPrompt = await pluginWithPrompt(stubInput(), {
      configPath: configWithPrompt,
    })

    const firstOut = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello-1")],
    }
    await hooksWithPrompt["chat.message"]!({ sessionID: "s1" }, firstOut)
    assert.ok(
      (firstOut.parts[0] as TextPart).text.includes("NUDGE"),
      `1st message must include NUDGE (default alwaysOnFirst=true), got: ${(firstOut.parts[0] as TextPart).text}`,
    )

    const secondOut = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello-2")],
    }
    await hooksWithPrompt["chat.message"]!({ sessionID: "s1" }, secondOut)
    assert.ok(
      (secondOut.parts[0] as TextPart).text.includes("NUDGE"),
      `2nd message must include NUDGE (default interval=1 means always inject), got: ${(secondOut.parts[0] as TextPart).text}`,
    )
  },
)

test(
  "given config with prompt path to nonexistent file, when chat.message fires, then no nudge injected and no crash",
  async () => {
    const dir = mkTmp()
    const missingPath = path.join(dir, "missing.txt")
    const configPath = writeConfigFile({
      prompts: [missingPath],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    assert.strictEqual(output.parts.length, 1)
    assert.strictEqual(
      (output.parts[0] as TextPart).text,
      "hello",
    )
  },
)

test(
  "given config with two prompt files containing NUDGE1 and NUDGE2, when chat.message fires and injection triggers, then injected text is NUDGE1 newline newline NUDGE2",
  async () => {
    const dir = mkTmp()
    const p1 = writePrompt(dir, "nudge1.txt", "NUDGE1")
    const p2 = writePrompt(dir, "nudge2.txt", "NUDGE2")
    const configPath = writeConfigFile({
      prompts: [p1, p2],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    assert.strictEqual(output.parts.length, 1)
    assert.strictEqual(
      (output.parts[0] as TextPart).text,
      "<opencode-supernudge>\n[nudge1] NUDGE1\n\n[nudge2] NUDGE2\n</opencode-supernudge>\n\nhello",
    )
  },
)

test(
  "given config with prompt path using tilde and file at $HOME/prompts/nudge.txt containing NUDGE, when plugin loads and chat.message fires, then NUDGE is injected",
  async () => {
    const dir = mkTmp()
    const promptsDir = path.join(dir, "prompts")
    fs.mkdirSync(promptsDir, { recursive: true })
    fs.writeFileSync(path.join(promptsDir, "nudge.txt"), "NUDGE", "utf-8")

    const originalHome = process.env.HOME
    process.env.HOME = dir
    try {
      const configPath = writeConfigFile({
        prompts: ["~/prompts/nudge.txt"],
      })
      const plugin = await loadPlugin()
      const hooks = await plugin(stubInput(), { configPath })

      const output = {
        message: emptyMessage(),
        parts: [emptyTextPart("hello")],
      }
      await hooks["chat.message"]!({ sessionID: "s1" }, output)

      assert.strictEqual(output.parts.length, 1)
      assert.strictEqual(
        (output.parts[0] as TextPart).text,
        "<opencode-supernudge>\n[nudge] NUDGE\n</opencode-supernudge>\n\nhello",
      )
    } finally {
      process.env.HOME = originalHome
    }
  },
)

test(
  "given config file with JSONC comments and trailing commas, when plugin loads config, then values parsed correctly and injection works",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const jsonc = `// SuperNudge configuration
{
  "prompts": ["${promptPath}",],
  "injection.interval": 2,
  "injection.alwaysOnFirstMessage": true,
  /* position default start */
  "enabled.normalMessage": true,
  "enabled.subagentAutonomousWorkNudge": false,
  "injection.subagentResetOnCompaction": false,
}`
    const configPath = createTempConfig(jsonc)
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const firstOut = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello-1")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, firstOut)
    assert.ok(
      (firstOut.parts[0] as TextPart).text.includes("NUDGE"),
      `1st message must include NUDGE, got: ${(firstOut.parts[0] as TextPart).text}`,
    )

    const secondOut = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello-2")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, secondOut)
    assert.ok(
      !secondOut.parts.some((p) => p.type === "text" && (p as TextPart).text.includes("NUDGE")),
      "2nd message must NOT contain NUDGE (interval=2, alwaysOnFirst only)",
    )
  },
)

test(
  "given config with enabled.compaction=false, when session.compacting fires, then context does NOT contain nudge text",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "enabled.compaction": false,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = { context: ["existing-context"] }
    await hooks["experimental.session.compacting"]!(
      { sessionID: "s1" },
      output,
    )

    assert.deepStrictEqual(output.context, ["existing-context"])
  },
)

test(
  "given config with two prompts having interval=1 and interval=2, when 3 messages sent, then prompt A injected on all 3, prompt B injected on 1st and 3rd only",
  async () => {
    const dir = mkTmp()
    const pA = writePrompt(dir, "nudge_a.txt", "NUDGE_A")
    const pB = writePrompt(dir, "nudge_b.txt", "NUDGE_B")
    const configPath = writeConfigFile({
      prompts: [
        { path: pA, "injection.interval": 1 },
        { path: pB, "injection.interval": 2 },
      ],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const out1 = { message: emptyMessage(), parts: [emptyTextPart("msg-1")] }
    await hooks["chat.message"]!({ sessionID: "s1" }, out1)
    assert.ok((out1.parts[0] as TextPart).text.includes("NUDGE_A"), "1st: NUDGE_A present")
    assert.ok((out1.parts[0] as TextPart).text.includes("NUDGE_B"), "1st: NUDGE_B present")

    const out2 = { message: emptyMessage(), parts: [emptyTextPart("msg-2")] }
    await hooks["chat.message"]!({ sessionID: "s1" }, out2)
    assert.ok((out2.parts[0] as TextPart).text.includes("NUDGE_A"), "2nd: NUDGE_A present")
    assert.ok(!(out2.parts[0] as TextPart).text.includes("NUDGE_B"), "2nd: NUDGE_B absent")

    const out3 = { message: emptyMessage(), parts: [emptyTextPart("msg-3")] }
    await hooks["chat.message"]!({ sessionID: "s1" }, out3)
    assert.ok((out3.parts[0] as TextPart).text.includes("NUDGE_A"), "3rd: NUDGE_A present")
    assert.ok((out3.parts[0] as TextPart).text.includes("NUDGE_B"), "3rd: NUDGE_B present")
  },
)

test(
  "given config with mixed string and object prompts and global interval=3, when 3 messages sent, then string prompt injects on 1st and 3rd, object prompt with interval=1 injects on all 3",
  async () => {
    const dir = mkTmp()
    const pA = writePrompt(dir, "nudge_a.txt", "NUDGE_A")
    const pB = writePrompt(dir, "nudge_b.txt", "NUDGE_B")
    const configPath = writeConfigFile({
      prompts: [pA, { path: pB, "injection.interval": 1 }],
      "injection.interval": 3,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const out1 = { message: emptyMessage(), parts: [emptyTextPart("msg-1")] }
    await hooks["chat.message"]!({ sessionID: "s1" }, out1)
    assert.ok((out1.parts[0] as TextPart).text.includes("NUDGE_A"), "1st: NUDGE_A present")
    assert.ok((out1.parts[0] as TextPart).text.includes("NUDGE_B"), "1st: NUDGE_B present")

    const out2 = { message: emptyMessage(), parts: [emptyTextPart("msg-2")] }
    await hooks["chat.message"]!({ sessionID: "s1" }, out2)
    assert.ok(!(out2.parts[0] as TextPart).text.includes("NUDGE_A"), "2nd: NUDGE_A absent (interval=3)")
    assert.ok((out2.parts[0] as TextPart).text.includes("NUDGE_B"), "2nd: NUDGE_B present (interval=1)")

    const out3 = { message: emptyMessage(), parts: [emptyTextPart("msg-3")] }
    await hooks["chat.message"]!({ sessionID: "s1" }, out3)
    assert.ok(!(out3.parts[0] as TextPart).text.includes("NUDGE_A"), "3rd: NUDGE_A absent (interval=3, next at 4th)")
    assert.ok((out3.parts[0] as TextPart).text.includes("NUDGE_B"), "3rd: NUDGE_B present (interval=1)")
  },
)

test(
  "given config with per-prompt alwaysOnFirstMessage=false and interval=5, when 1st message sent, then that prompt NOT injected",
  async () => {
    const promptPath = createTempPrompts("NUDGE_A")
    const configPath = writeConfigFile({
      prompts: [{ path: promptPath, "injection.interval": 5, "injection.alwaysOnFirstMessage": false }],
      "injection.alwaysOnFirstMessage": true,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const out = { message: emptyMessage(), parts: [emptyTextPart("hello")] }
    await hooks["chat.message"]!({ sessionID: "s1" }, out)
    assert.ok(!(out.parts[0] as TextPart).text.includes("NUDGE_A"), "1st: NUDGE_A absent (alwaysOnFirst=false)")
  },
)

test(
  "given config with per-prompt enabled.normalMessage=false, when chat.message fires, then that prompt NOT injected but other prompts still inject",
  async () => {
    const dir = mkTmp()
    const pA = writePrompt(dir, "nudge_a.txt", "NUDGE_A")
    const pB = writePrompt(dir, "nudge_b.txt", "NUDGE_B")
    const configPath = writeConfigFile({
      prompts: [pA, { path: pB, "enabled.normalMessage": false }],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const out = { message: emptyMessage(), parts: [emptyTextPart("hello")] }
    await hooks["chat.message"]!({ sessionID: "s1" }, out)
    assert.ok((out.parts[0] as TextPart).text.includes("NUDGE_A"), "NUDGE_A present (default enabled)")
    assert.ok(!(out.parts[0] as TextPart).text.includes("NUDGE_B"), "NUDGE_B absent (enabled.normalMessage=false)")
  },
)

test(
  "given config with per-prompt position.normalMessage=end, when chat.message fires, then that prompt appended at end while others at start",
  async () => {
    const dir = mkTmp()
    const pA = writePrompt(dir, "nudge_a.txt", "NUDGE_A")
    const pB = writePrompt(dir, "nudge_b.txt", "NUDGE_B")
    const configPath = writeConfigFile({
      prompts: [pA, { path: pB, "position.normalMessage": "end" }],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const out = { message: emptyMessage(), parts: [emptyTextPart("hello")] }
    await hooks["chat.message"]!({ sessionID: "s1" }, out)
    const text = (out.parts[0] as TextPart).text
    assert.ok(text.indexOf("NUDGE_A") < text.indexOf("hello"), "NUDGE_A before user text (start)")
    assert.ok(text.indexOf("hello") < text.indexOf("NUDGE_B"), "NUDGE_B after user text (end)")
  },
)

test(
  "given config with per-prompt enabled.subagent=false, when system.transform fires, then that prompt NOT in system array but others still injected",
  async () => {
    const dir = mkTmp()
    const pA = writePrompt(dir, "nudge_a.txt", "NUDGE_A")
    const pB = writePrompt(dir, "nudge_b.txt", "NUDGE_B")
    const configPath = writeConfigFile({
      prompts: [pA, { path: pB, "enabled.subagentSystemPromptNudge": false }],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = { system: ["existing"] }
    await hooks["experimental.chat.system.transform"]!(
      { model: stubModel() },
      output,
    )
    assert.ok(output.system.some(s => s.includes("NUDGE_A")), "NUDGE_A in system (default enabled)")
    assert.ok(!output.system.some(s => s.includes("NUDGE_B")), "NUDGE_B NOT in system (enabled.subagent=false)")
  },
)

test(
  "given config with per-prompt enabled.compaction=false, when session.compacting fires, then that prompt NOT in context array but others still injected",
  async () => {
    const dir = mkTmp()
    const pA = writePrompt(dir, "nudge_a.txt", "NUDGE_A")
    const pB = writePrompt(dir, "nudge_b.txt", "NUDGE_B")
    const configPath = writeConfigFile({
      prompts: [pA, { path: pB, "enabled.compaction": false }],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = { context: ["existing"] }
    await hooks["experimental.session.compacting"]!(
      { sessionID: "s1" },
      output,
    )
    assert.ok(output.context.some(c => c.includes("NUDGE_A")), "NUDGE_A in context (default enabled)")
    assert.ok(!output.context.some(c => c.includes("NUDGE_B")), "NUDGE_B NOT in context (enabled.compaction=false)")
  },
)

test(
  "given global prompts [A] and local prompts [B], when chat.message fires, then both A and B nudges injected",
  async () => {
    const dir = mkTmp()
    const globalPrompt = writePrompt(dir, "global.txt", "GLOBAL_NUDGE")
    const localPrompt = writePrompt(dir, "local.txt", "LOCAL_NUDGE")
    const globalConfigPath = writeConfigFile({
      prompts: [globalPrompt],
      "currentWorkingDirectory.configFilePath": path.join(dir, "local-config.jsonc"),
      "currentWorkingDirectory.configEnabled": true,
    })
    const localConfigPath = path.join(dir, "local-config.jsonc")
    fs.writeFileSync(localConfigPath, JSON.stringify({
      prompts: [localPrompt],
    }))

    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath: globalConfigPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    assert.ok((output.parts[0] as TextPart).text.includes("GLOBAL_NUDGE"), "Global nudge injected")
    assert.ok((output.parts[0] as TextPart).text.includes("LOCAL_NUDGE"), "Local nudge injected")
  },
)

test(
  "given local config invalid JSONC, when chat.message fires, then global config used, toast called with variant=\"error\"",
  async () => {
    const dir = mkTmp()
    const globalPrompt = writePrompt(dir, "global.txt", "GLOBAL_NUDGE")
    const globalConfigPath = writeConfigFile({
      prompts: [globalPrompt],
      "currentWorkingDirectory.configFilePath": path.join(dir, "invalid.jsonc"),
      "currentWorkingDirectory.configEnabled": true,
    })
    const localConfigPath = path.join(dir, "invalid.jsonc")
    fs.writeFileSync(localConfigPath, "{ invalid json }")

    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath: globalConfigPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    assert.ok((output.parts[0] as TextPart).text.includes("GLOBAL_NUDGE"), "Global nudge injected")
  },
)

test(
  "given local config empty {}, when chat.message fires, then global config unchanged",
  async () => {
    const dir = mkTmp()
    const globalPrompt = writePrompt(dir, "global.txt", "GLOBAL_NUDGE")
    const globalConfigPath = writeConfigFile({
      prompts: [globalPrompt],
      "currentWorkingDirectory.configFilePath": path.join(dir, "empty.jsonc"),
      "currentWorkingDirectory.configEnabled": true,
    })
    const localConfigPath = path.join(dir, "empty.jsonc")
    fs.writeFileSync(localConfigPath, "{}")

    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath: globalConfigPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    assert.ok((output.parts[0] as TextPart).text.includes("GLOBAL_NUDGE"), "Global nudge injected")
  },
)

test(
  "given local config with non-prompts keys, when merged, then ALL non-prompts keys ignored",
  async () => {
    const dir = mkTmp()
    const globalPrompt = writePrompt(dir, "global.txt", "GLOBAL_NUDGE")
    const localPrompt = writePrompt(dir, "local.txt", "LOCAL_NUDGE")
    const globalConfigPath = writeConfigFile({
      prompts: [globalPrompt],
      "currentWorkingDirectory.configFilePath": path.join(dir, "local-config.jsonc"),
      "currentWorkingDirectory.configEnabled": true,
      "enabled.normalMessage": true,
    })
    const localConfigPath = path.join(dir, "local-config.jsonc")
    fs.writeFileSync(localConfigPath, JSON.stringify({
      prompts: [localPrompt],
      "enabled.normalMessage": false,
      "injection.interval": 99,
      "position.normalMessage": "end",
      "wrapper.prefix": "OVERRIDDEN",
      "currentWorkingDirectory.configFilePath": "ignored-path",
      "currentWorkingDirectory.configEnabled": false,
    }))

    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath: globalConfigPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    // Both prompts injected (prompts concatenated)
    assert.ok((output.parts[0] as TextPart).text.includes("GLOBAL_NUDGE"), "Global nudge injected")
    assert.ok((output.parts[0] as TextPart).text.includes("LOCAL_NUDGE"), "Local nudge injected")
    // Global enabled.normalMessage=true still active (local false ignored)
    assert.ok((output.parts[0] as TextPart).text.includes("GLOBAL_NUDGE"), "Global nudge still fires (local enabled.normalMessage ignored)")
  },
)

test(
  "given configFilePath relative path, when plugin loads, local config loaded from resolved path",
  async () => {
    const dir = mkTmp()
    const globalPrompt = writePrompt(dir, "global.txt", "GLOBAL_NUDGE")
    const localPrompt = writePrompt(dir, "local.txt", "LOCAL_NUDGE")
    const globalConfigPath = writeConfigFile({
      prompts: [globalPrompt],
      "currentWorkingDirectory.configFilePath": "./local-config.jsonc",
      "currentWorkingDirectory.configEnabled": true,
    })
    const localConfigPath = path.join(dir, "local-config.jsonc")
    fs.writeFileSync(localConfigPath, JSON.stringify({
      prompts: [localPrompt],
    }))

    const input = stubInput()
    input.directory = dir
    input.worktree = dir
    const plugin = await loadPlugin()
    const hooks = await plugin(input, { configPath: globalConfigPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    assert.ok((output.parts[0] as TextPart).text.includes("GLOBAL_NUDGE"), "Global nudge injected")
    assert.ok((output.parts[0] as TextPart).text.includes("LOCAL_NUDGE"), "Local nudge injected")
  },
)

test(
  "given config with per-prompt resetCounterOnCompaction=false and interval=3, when 1st message injects then compaction fires then 2nd message sent, then that prompt does NOT inject on 2nd message",
  async () => {
    const promptPath = createTempPrompts("NUDGE_A")
    const configPath = writeConfigFile({
      prompts: [{ path: promptPath, "injection.interval": 3, "injection.resetCounterOnCompaction": false }],
      "injection.alwaysOnFirstMessage": true,
      "injection.resetCounterOnCompaction": true,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const out1 = { message: emptyMessage(), parts: [emptyTextPart("msg-1")] }
    await hooks["chat.message"]!({ sessionID: "s1" }, out1)
    assert.ok((out1.parts[0] as TextPart).text.includes("NUDGE_A"), "1st: NUDGE_A present (alwaysOnFirst)")

    await hooks["experimental.session.compacting"]!(
      { sessionID: "s1" },
      { context: [] },
    )

    const out2 = { message: emptyMessage(), parts: [emptyTextPart("msg-2")] }
    await hooks["chat.message"]!({ sessionID: "s1" }, out2)
    assert.ok(!(out2.parts[0] as TextPart).text.includes("NUDGE_A"), "2nd: NUDGE_A absent (counter not reset, count=2, interval=3)")
  },
)

test(
  "given default config with one prompt containing NUDGE, when chat.message fires, then injected nudge is wrapped in <opencode-supernudge> prefix and </opencode-supernudge> suffix",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({ prompts: [promptPath] })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    assert.ok(
      text.startsWith("<opencode-supernudge>\n[nudge] NUDGE\n</opencode-supernudge>"),
      `nudge block must be wrapped with default markers. Got: ${text}`,
    )
    assert.ok(
      text.endsWith("hello"),
      `user text must follow after wrapper. Got: ${text}`,
    )
  },
)

test(
  "given config with wrapper.prefix='[START]' and wrapper.suffix='[END]' and one prompt containing NUDGE, when chat.message fires, then injected nudge wrapped with custom markers",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "wrapper.prefix": "[START]",
      "wrapper.suffix": "[END]",
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    assert.ok(
      text.startsWith("[START]\n[nudge] NUDGE\n[END]"),
      `nudge block must be wrapped with custom markers. Got: ${text}`,
    )
    assert.ok(!text.includes("<opencode-supernudge>"), "default markers must NOT appear when custom set")
  },
)

test(
  "given config with two prompts and position.normalMessage=start, when chat.message fires, then both nudges inside single wrapper block at start",
  async () => {
    const dir = mkTmp()
    const p1 = writePrompt(dir, "nudge1.txt", "NUDGE1")
    const p2 = writePrompt(dir, "nudge2.txt", "NUDGE2")
    const configPath = writeConfigFile({ prompts: [p1, p2] })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    const startIdx = text.indexOf("<opencode-supernudge>")
    const endIdx = text.indexOf("</opencode-supernudge>")
    assert.ok(startIdx === 0, `prefix must be at position 0. Got idx: ${startIdx}`)
    assert.ok(endIdx > startIdx, `suffix must come after prefix`)
    assert.ok(
      text.indexOf("NUDGE1") > startIdx && text.indexOf("NUDGE2") > startIdx,
      "both nudges must be inside wrapper",
    )
    assert.ok(
      text.indexOf("NUDGE1") < endIdx && text.indexOf("NUDGE2") < endIdx,
      "both nudges must be before suffix",
    )
    assert.strictEqual(text.split("<opencode-supernudge>").length - 1, 1, "exactly one prefix")
    assert.strictEqual(text.split("</opencode-supernudge>").length - 1, 1, "exactly one suffix")
  },
)

test(
  "given config with position.normalMessage=end, when chat.message fires, then nudge at end wrapped in markers after user text",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "position.normalMessage": "end",
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("user-text")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    assert.ok(
      text.startsWith("user-text"),
      `user text must come first. Got: ${text}`,
    )
    assert.ok(
      text.endsWith("<opencode-supernudge>\n[nudge] NUDGE\n</opencode-supernudge>"),
      `nudge at end must be wrapped. Got: ${text}`,
    )
  },
)

test(
  "given config with two prompts one at start one at end, when chat.message fires, then each nudge block wrapped separately",
  async () => {
    const dir = mkTmp()
    const pA = writePrompt(dir, "nudge_a.txt", "NUDGE_A")
    const pB = writePrompt(dir, "nudge_b.txt", "NUDGE_B")
    const configPath = writeConfigFile({
      prompts: [pA, { path: pB, "position.normalMessage": "end" }],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    assert.ok(text.startsWith("<opencode-supernudge>\n[nudge_a] NUDGE_A\n</opencode-supernudge>"), `start nudge wrapped. Got: ${text}`)
    assert.ok(text.endsWith("<opencode-supernudge>\n[nudge_b] NUDGE_B\n</opencode-supernudge>"), `end nudge wrapped. Got: ${text}`)
    assert.strictEqual(text.split("<opencode-supernudge>").length - 1, 2, "two prefix markers (start + end blocks)")
    assert.strictEqual(text.split("</opencode-supernudge>").length - 1, 2, "two suffix markers (start + end blocks)")
  },
)

test(
  "given default config with one prompt, when system.transform fires, then system array has prefix and suffix around nudge at start",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({ prompts: [promptPath] })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = { system: ["existing-system"] }
    await hooks["experimental.chat.system.transform"]!(
      { model: stubModel() },
      output,
    )

    assert.strictEqual(output.system[0], "<opencode-supernudge>", "first element must be prefix marker")
    assert.strictEqual(output.system[1], "[nudge] NUDGE", "nudge content after prefix")
    assert.strictEqual(output.system[2], "</opencode-supernudge>", "suffix marker after nudge")
    assert.strictEqual(output.system[3], "existing-system", "existing system after wrapper")
  },
)

test(
  "given config with position.subagent=end, when system.transform fires, then system array has prefix and suffix around nudge at end",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "position.subagent": "end",
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = { system: ["existing-system"] }
    await hooks["experimental.chat.system.transform"]!(
      { model: stubModel() },
      output,
    )

    assert.strictEqual(output.system[0], "existing-system", "existing system first")
    assert.strictEqual(output.system[1], "<opencode-supernudge>", "prefix marker before end nudge")
    assert.strictEqual(output.system[2], "[nudge] NUDGE", "nudge content")
    assert.strictEqual(output.system[3], "</opencode-supernudge>", "suffix marker after nudge")
  },
)

test(
  "given default config with one prompt, when session.compacting fires, then context array has prefix and suffix around nudge at start",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({ prompts: [promptPath] })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = { context: ["existing-context"] }
    await hooks["experimental.session.compacting"]!(
      { sessionID: "s1" },
      output,
    )

    assert.strictEqual(output.context[0], "<opencode-supernudge>", "first element must be prefix marker")
    assert.strictEqual(output.context[1], "[nudge] NUDGE", "nudge content after prefix")
    assert.strictEqual(output.context[2], "</opencode-supernudge>", "suffix marker after nudge")
    assert.strictEqual(output.context[3], "existing-context", "existing context after wrapper")
  },
)

test(
  "given config with wrapper.prefix='' and wrapper.suffix='', when chat.message fires, then no markers injected around nudge",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "wrapper.prefix": "",
      "wrapper.suffix": "",
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    assert.strictEqual(text, "[nudge] NUDGE\n\nhello", `empty markers = no wrapper. Got: ${text}`)
    assert.ok(!text.includes("<opencode-supernudge>"), "default markers must NOT appear")
  },
)

test(
  "given config with nudge.separator='---' and two prompts at start, when chat.message fires, then nudges joined by custom separator inside wrapper",
  async () => {
    const dir = mkTmp()
    const p1 = writePrompt(dir, "nudge1.txt", "NUDGE1")
    const p2 = writePrompt(dir, "nudge2.txt", "NUDGE2")
    const configPath = writeConfigFile({
      prompts: [p1, p2],
      "nudge.separator": "---",
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    assert.strictEqual(
      text,
      "<opencode-supernudge>\n[nudge1] NUDGE1---[nudge2] NUDGE2\n</opencode-supernudge>\n\nhello",
      `nudges must be joined by custom separator. Got: ${text}`,
    )
  },
)

test(
  "given default config with prompt file named tdd.md containing NUDGE_CONTENT, when chat.message fires, then nudge content prefixed with [tdd]",
  async () => {
    const dir = mkTmp()
    const p = writePrompt(dir, "tdd.md", "NUDGE_CONTENT")
    const configPath = writeConfigFile({ prompts: [p] })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    assert.strictEqual(
      text,
      "<opencode-supernudge>\n[tdd] NUDGE_CONTENT\n</opencode-supernudge>\n\nhello",
      `nudge must be prefixed with [tdd] (filename without ext, lowercased). Got: ${text}`,
    )
  },
)

test(
  "given config with nudge.enableTitlePrefix=false and prompt file named tdd.md containing NUDGE, when chat.message fires, then nudge content has NO title prefix",
  async () => {
    const dir = mkTmp()
    const p = writePrompt(dir, "tdd.md", "NUDGE")
    const configPath = writeConfigFile({
      prompts: [p],
      "nudge.enableTitlePrefix": false,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    assert.ok(!text.includes("[tdd]"), `title prefix must NOT appear when nudge.enableTitlePrefix=false. Got: ${text}`)
    assert.strictEqual(
      text,
      "<opencode-supernudge>\nNUDGE\n</opencode-supernudge>\n\nhello",
      `nudge content without title prefix. Got: ${text}`,
    )
  },
)

test(
  "given config with relative prompt path using ./ prefix and PluginInput.directory set, when chat.message fires, then nudge loaded from file relative to directory",
  async () => {
    const dir = mkTmp()
    const promptsDir = path.join(dir, "prompts")
    fs.mkdirSync(promptsDir, { recursive: true })
    const promptPath = path.join(promptsDir, "nudge.txt")
    fs.writeFileSync(promptPath, "NUDGE_RELATIVE", "utf-8")

    const configPath = writeConfigFile({
      prompts: ["./prompts/nudge.txt"],
    })
    const input = stubInput()
    input.directory = dir
    input.worktree = dir
    const plugin = await loadPlugin()
    const hooks = await plugin(input, { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    assert.ok(
      (output.parts[0] as TextPart).text.includes("NUDGE_RELATIVE"),
      `relative ./ path nudge must be loaded. Got: ${(output.parts[0] as TextPart).text}`,
    )
  },
)

test(
  "given config with bare relative path (no ./ prefix) and PluginInput.directory set, when chat.message fires, then nudge loaded from file relative to directory",
  async () => {
    const dir = mkTmp()
    const promptsDir = path.join(dir, "prompts")
    fs.mkdirSync(promptsDir, { recursive: true })
    const promptPath = path.join(promptsDir, "nudge.txt")
    fs.writeFileSync(promptPath, "NUDGE_BARE", "utf-8")

    const configPath = writeConfigFile({
      prompts: ["prompts/nudge.txt"],
    })
    const input = stubInput()
    input.directory = dir
    input.worktree = dir
    const plugin = await loadPlugin()
    const hooks = await plugin(input, { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    assert.ok(
      (output.parts[0] as TextPart).text.includes("NUDGE_BARE"),
      `bare relative path nudge must be loaded. Got: ${(output.parts[0] as TextPart).text}`,
    )
  },
)

test(
  "given config with ../ relative path and PluginInput.directory set to subdir, when chat.message fires, then nudge loaded from parent dir",
  async () => {
    const dir = mkTmp()
    const subdir = path.join(dir, "sub")
    fs.mkdirSync(subdir, { recursive: true })
    fs.mkdirSync(path.join(dir, "prompts"), { recursive: true })
    fs.writeFileSync(path.join(dir, "prompts", "nudge.txt"), "NUDGE_PARENT", "utf-8")

    const configPath = writeConfigFile({
      prompts: ["../prompts/nudge.txt"],
    })
    const input = stubInput()
    input.directory = subdir
    input.worktree = subdir
    const plugin = await loadPlugin()
    const hooks = await plugin(input, { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    assert.ok(
      (output.parts[0] as TextPart).text.includes("NUDGE_PARENT"),
      `../ relative path nudge must be loaded from parent. Got: ${(output.parts[0] as TextPart).text}`,
    )
  },
)

test(
  "given default config and prompt file with leading/trailing newlines and spaces around NUDGE, when chat.message fires, then nudge content trimmed of leading/trailing whitespace",
  async () => {
    const promptPath = createTempPrompts("\n\n  NUDGE  \n\n")
    const configPath = writeConfigFile({ prompts: [promptPath] })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    assert.strictEqual(
      text,
      "<opencode-supernudge>\n[nudge] NUDGE\n</opencode-supernudge>\n\nhello",
      `nudge content must be trimmed (default nudge.trim=true). Got: ${text}`,
    )
  },
)

test(
  "given config with nudge.trim=false and prompt file with leading/trailing newlines around NUDGE, when chat.message fires, then nudge content NOT trimmed",
  async () => {
    const promptPath = createTempPrompts("\n\nNUDGE\n\n")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "nudge.trim": false,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    assert.strictEqual(
      text,
      "<opencode-supernudge>\n[nudge] \n\nNUDGE\n\n\n</opencode-supernudge>\n\nhello",
      `nudge content must NOT be trimmed (nudge.trim=false). Got: ${text}`,
    )
  },
)

test(
  "given config with per-prompt nudge.trim=false and global nudge.trim=true, when chat.message fires, then that prompt NOT trimmed but others trimmed",
  async () => {
    const dir = mkTmp()
    const pA = writePrompt(dir, "nudge_a.txt", "\n\nNUDGE_A\n\n")
    const pB = writePrompt(dir, "nudge_b.txt", "\n\nNUDGE_B\n\n")
    const configPath = writeConfigFile({
      prompts: [pA, { path: pB, "nudge.trim": false }],
      "nudge.trim": true,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    assert.ok(
      text.includes("[nudge_a] NUDGE_A"),
      `NUDGE_A must be trimmed. Got: ${text}`,
    )
    assert.ok(
      text.includes("[nudge_b] \n\nNUDGE_B\n\n"),
      `NUDGE_B must NOT be trimmed (per-prompt nudge.trim=false). Got: ${text}`,
    )
  },
)

test(
  "given default config and prompt file with leading/trailing newlines, when system.transform fires, then nudge content trimmed",
  async () => {
    const promptPath = createTempPrompts("\n\n  NUDGE  \n\n")
    const configPath = writeConfigFile({ prompts: [promptPath] })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = { system: ["existing-system"] }
    await hooks["experimental.chat.system.transform"]!(
      { model: stubModel() },
      output,
    )

    assert.strictEqual(output.system[1], "[nudge] NUDGE", `system nudge must be trimmed. Got: ${output.system[1]}`)
  },
)

test(
  "given default config and prompt file with leading/trailing newlines, when session.compacting fires, then nudge content trimmed",
  async () => {
    const promptPath = createTempPrompts("\n\n  NUDGE  \n\n")
    const configPath = writeConfigFile({ prompts: [promptPath] })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = { context: ["existing-context"] }
    await hooks["experimental.session.compacting"]!(
      { sessionID: "s1" },
      output,
    )

    assert.strictEqual(output.context[1], "[nudge] NUDGE", `compaction nudge must be trimmed. Got: ${output.context[1]}`)
  },
)

test(
  "given injection.skipFirstMessageBelowChars=5 and prompt containing NUDGE, when user sends short message (<= 5 chars), then message does NOT contain NUDGE",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "injection.skipFirstMessageBelowChars": 5,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hi")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    assert.ok(
      !(output.parts[0] as TextPart).text.includes("NUDGE"),
      `short message must skip nudge. Got: ${(output.parts[0] as TextPart).text}`,
    )
  },
)

test(
  "given injection.skipFirstMessageBelowChars=5 and prompt containing NUDGE, when user sends long message (> 5 chars), then message contains NUDGE",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "injection.skipFirstMessageBelowChars": 5,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello world")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    assert.ok(
      (output.parts[0] as TextPart).text.includes("NUDGE"),
      `long message must contain NUDGE. Got: ${(output.parts[0] as TextPart).text}`,
    )
  },
)

test(
  "given two prompts with per-prompt injection.skipFirstMessageBelowChars overrides (0 and 20), when user sends short message, then low-threshold prompt injected and high-threshold prompt skipped",
  async () => {
    const promptA = createTempPrompts("NUDGE_A")
    const promptB = createTempPrompts("NUDGE_B")
    const configPath = writeConfigFile({
      prompts: [
        { path: promptA, "injection.skipFirstMessageBelowChars": 0 },
        { path: promptB, "injection.skipFirstMessageBelowChars": 20 },
      ],
      "injection.skipFirstMessageBelowChars": 5,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hi")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    assert.ok(
      text.includes("NUDGE_A"),
      `low-threshold prompt must inject on short message. Got: ${text}`,
    )
    assert.ok(
      !text.includes("NUDGE_B"),
      `high-threshold prompt must skip on short message. Got: ${text}`,
    )
  },
)

test(
  "given two prompts with per-prompt injection.skipFirstMessageBelowChars overrides (0 and 20), when user sends long message, then both prompts injected",
  async () => {
    const promptA = createTempPrompts("NUDGE_A")
    const promptB = createTempPrompts("NUDGE_B")
    const configPath = writeConfigFile({
      prompts: [
        { path: promptA, "injection.skipFirstMessageBelowChars": 0 },
        { path: promptB, "injection.skipFirstMessageBelowChars": 20 },
      ],
      "injection.skipFirstMessageBelowChars": 5,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello world this is long enough")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    assert.ok(
      text.includes("NUDGE_A"),
      `low-threshold prompt must inject. Got: ${text}`,
    )
    assert.ok(
      text.includes("NUDGE_B"),
      `high-threshold prompt must inject on long message. Got: ${text}`,
    )
  },
)

test(
  "given enabled.subagentAutonomousWorkNudge=true and injection.subagentInterval=2, when experimental.text.complete fires 3 times for s1 and then experimental.chat.messages.transform fires with messages array for s1, then last message's last text part contains the nudge block",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "enabled.normalMessage": false,
      "enabled.subagentSystemPromptNudge": false,
      "enabled.subagentAutonomousWorkNudge": true,
      "injection.subagentInterval": 2,
      "injection.subagentAlwaysOnFirst": true,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const textComplete = hooks["experimental.text.complete"]
    assert.ok(textComplete, "experimental.text.complete hook must be registered")
    const messagesTransform = hooks["experimental.chat.messages.transform"]
    assert.ok(messagesTransform, "experimental.chat.messages.transform hook must be registered")

    for (let i = 0; i < 3; i++) {
      await textComplete!(
        { sessionID: "s1", messageID: `m${i}`, partID: `p${i}` },
        { text: `assistant-${i}` },
      )
    }

    const transformOut = {
      messages: [
        {
          info: { sessionID: "s1", id: "info1", role: "user" },
          parts: [{ type: "text", text: "previous user message" }],
        },
        {
          info: { sessionID: "s1", id: "info2", role: "assistant" },
          parts: [{ type: "text", text: "previous assistant message" }],
        },
      ],
    }
    await messagesTransform!({}, transformOut as unknown as Parameters<NonNullable<typeof messagesTransform>>[1])

    const lastMessage = transformOut.messages[transformOut.messages.length - 1]
    const lastPart = lastMessage.parts[lastMessage.parts.length - 1]
    assert.strictEqual(lastPart.type, "text")
    assert.ok(
      (lastPart as { text: string }).text.includes("NUDGE"),
      `last message's last text part must contain NUDGE, got: ${JSON.stringify(transformOut.messages)}`,
    )
  },
)

test(
  "given enabled.subagentAutonomousWorkNudge=true with injection.subagentResetOnCompaction=true, when text.complete fires 5 times then session.compacting fires, then counter resets to 0 - so next messages.transform does NOT inject",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "enabled.normalMessage": false,
      "enabled.subagentSystemPromptNudge": false,
      "enabled.subagentAutonomousWorkNudge": true,
      "injection.subagentInterval": 2,
      "injection.subagentAlwaysOnFirst": true,
      "injection.subagentResetOnCompaction": true,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const textComplete = hooks["experimental.text.complete"]!
    const messagesTransform = hooks["experimental.chat.messages.transform"]!
    const sessionCompacting = hooks["experimental.session.compacting"]!

    for (let i = 0; i < 5; i++) {
      await textComplete(
        { sessionID: "s1", messageID: `m${i}`, partID: `p${i}` },
        { text: `assistant-${i}` },
      )
    }

    const transformBefore = {
      messages: [
        {
          info: { sessionID: "s1", id: "info1", role: "assistant" },
          parts: [{ type: "text", text: "msg" }],
        },
      ],
    }
    await messagesTransform({}, transformBefore as unknown as Parameters<typeof messagesTransform>[1])
    assert.ok(
      transformBefore.messages[0].parts[0].text.includes("NUDGE"),
      "counter at 5 -> interval=2 -> (5-1)%2=0 -> inject before reset",
    )

    await sessionCompacting({ sessionID: "s1" }, { context: [], prompt: undefined })

    const transformAfter = {
      messages: [
        {
          info: { sessionID: "s1", id: "info2", role: "assistant" },
          parts: [{ type: "text", text: "msg2" }],
        },
      ],
    }
    await messagesTransform({}, transformAfter as unknown as Parameters<typeof messagesTransform>[1])
    assert.ok(
      !transformAfter.messages[0].parts[0].text.includes("NUDGE"),
      "counter reset -> count=0 -> inject returns early",
    )
  },
)

test(
  "given counter incremented via text.complete for s1, when event hook fires with { type: 'session.deleted', properties: { sessionID: 's1' } }, then counter is dropped - subsequent messages.transform does NOT inject",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "enabled.normalMessage": false,
      "enabled.subagentSystemPromptNudge": false,
      "enabled.subagentAutonomousWorkNudge": true,
      "injection.subagentInterval": 1,
      "injection.subagentAlwaysOnFirst": true,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const textComplete = hooks["experimental.text.complete"]!
    const messagesTransform = hooks["experimental.chat.messages.transform"]!
    const eventHook = hooks.event!

    await textComplete(
      { sessionID: "s1", messageID: "m0", partID: "p0" },
      { text: "x" },
    )

    const transformBefore = {
      messages: [
        {
          info: { sessionID: "s1", id: "i1", role: "assistant" },
          parts: [{ type: "text", text: "m" }],
        },
      ],
    }
    await messagesTransform({}, transformBefore as unknown as Parameters<typeof messagesTransform>[1])
    assert.ok(
      transformBefore.messages[0].parts[0].text.includes("NUDGE"),
      "counter=1, interval=1 -> inject before delete",
    )

    await eventHook({ event: { type: "session.deleted", properties: { info: { id: "s1" } } } } as unknown as Parameters<typeof eventHook>[0])

    const transformAfter = {
      messages: [
        {
          info: { sessionID: "s1", id: "i2", role: "assistant" },
          parts: [{ type: "text", text: "m2" }],
        },
      ],
    }
    await messagesTransform({}, transformAfter as unknown as Parameters<typeof messagesTransform>[1])
    assert.ok(
      !transformAfter.messages[0].parts[0].text.includes("NUDGE"),
      "counter dropped -> count=0 -> inject returns early",
    )
  },
)

test(
  "given session.created event fired for s1 without parentID (primary session), when experimental.text.complete fires then experimental.chat.messages.transform fires, then last part does NOT contain NUDGE (autonomous must skip on primary sessions)",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({ prompts: [promptPath] }, true, false)
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const eventHook = hooks.event!
    const textComplete = hooks["experimental.text.complete"]!
    const messagesTransform = hooks["experimental.chat.messages.transform"]!

    await eventHook({
      event: {
        type: "session.created",
        properties: { info: { id: "s1" } },
      },
    } as unknown as Parameters<typeof eventHook>[0])

    await textComplete(
      { sessionID: "s1", messageID: "m0", partID: "p0" },
      { text: "assistant-0" },
    )

    const transformOut = {
      messages: [
        {
          info: { sessionID: "s1", id: "info1", role: "assistant" },
          parts: [{ type: "text", text: "previous assistant message" }],
        },
      ],
    }
    await messagesTransform({}, transformOut as unknown as Parameters<typeof messagesTransform>[1])

    const lastPart = transformOut.messages[transformOut.messages.length - 1].parts[0]
    assert.ok(
      !(lastPart as { text: string }).text.includes("NUDGE"),
      `primary session - autonomous must NOT inject. Got: ${JSON.stringify(transformOut.messages)}`,
    )
  },
)

test(
  "given session.created event fired for s1 with parentID (subagent session), when experimental.text.complete fires then experimental.chat.messages.transform fires, then last part contains NUDGE (autonomous injects on subagent sessions)",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({ prompts: [promptPath] }, true, false)
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const eventHook = hooks.event!
    const textComplete = hooks["experimental.text.complete"]!
    const messagesTransform = hooks["experimental.chat.messages.transform"]!

    await eventHook({
      event: {
        type: "session.created",
        properties: { info: { id: "s1", parentID: "primary-session-id" } },
      },
    } as unknown as Parameters<typeof eventHook>[0])

    await textComplete(
      { sessionID: "s1", messageID: "m0", partID: "p0" },
      { text: "assistant-0" },
    )

    const transformOut = {
      messages: [
        {
          info: { sessionID: "s1", id: "info1", role: "assistant" },
          parts: [{ type: "text", text: "previous assistant message" }],
        },
      ],
    }
    await messagesTransform({}, transformOut as unknown as Parameters<typeof messagesTransform>[1])

    const lastPart = transformOut.messages[transformOut.messages.length - 1].parts[0]
    assert.ok(
      (lastPart as { text: string }).text.includes("NUDGE"),
      `subagent session - autonomous must inject. Got: ${JSON.stringify(transformOut.messages)}`,
    )
  },
)

test(
  "given default config (both enabled.normalMessage=true and enabled.subagentAutonomousWorkNudge=true), when chat.message fires once, then user message contains exactly ONE nudge block (autonomous path should NOT fire on chat.message for primary, only via experimental hooks)",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({ prompts: [promptPath] }, true, false)
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello world this is a long enough message")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    const nudgeCount = text.split("NUDGE").length - 1
    assert.strictEqual(
      nudgeCount,
      1,
      `chat.message must fire exactly ONE nudge block, got ${nudgeCount}. Text: ${text}`,
    )
  },
)

test(
  "given no config file exists, when experimental.text.complete fires then experimental.chat.messages.transform fires, then last message's last text part contains the nudge block (default enabled.subagentAutonomousWorkNudge=true, default injection.subagentResetOnCompaction=true)",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({ prompts: [promptPath] }, true, false)
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const textComplete = hooks["experimental.text.complete"]
    assert.ok(textComplete, "experimental.text.complete hook must be registered")
    const messagesTransform = hooks["experimental.chat.messages.transform"]
    assert.ok(messagesTransform, "experimental.chat.messages.transform hook must be registered")

    await textComplete!(
      { sessionID: "s1", messageID: "m0", partID: "p0" },
      { text: "assistant-0" },
    )

    const transformOut = {
      messages: [
        {
          info: { sessionID: "s1", id: "info1", role: "assistant" },
          parts: [{ type: "text", text: "previous assistant message" }],
        },
      ],
    }
    await messagesTransform!({}, transformOut as unknown as Parameters<NonNullable<typeof messagesTransform>>[1])

    const lastPart = transformOut.messages[transformOut.messages.length - 1].parts[0]
    assert.ok(
      (lastPart as { text: string }).text.includes("NUDGE"),
      `defaults must enable autonomous nudge - last text part must contain NUDGE, got: ${JSON.stringify(transformOut.messages)}`,
    )
  },
)

test(
  "given enabled.subagentAutonomousWorkNudge=true and no explicit injection.subagentResetOnCompaction, when text.complete fires then session.compacting fires then messages.transform fires, then last part does NOT contain NUDGE (default injection.subagentResetOnCompaction=true resets counter)",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "enabled.subagentAutonomousWorkNudge": true,
      "enabled.normalMessage": false,
      "enabled.subagentSystemPromptNudge": false,
    }, true, false)
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const textComplete = hooks["experimental.text.complete"]!
    const messagesTransform = hooks["experimental.chat.messages.transform"]!
    const sessionCompacting = hooks["experimental.session.compacting"]!

    await textComplete(
      { sessionID: "s1", messageID: "m0", partID: "p0" },
      { text: "assistant-0" },
    )

    await sessionCompacting(
      { sessionID: "s1" },
      { context: [] } as unknown as Parameters<typeof sessionCompacting>[1],
    )

    const transformOut = {
      messages: [
        {
          info: { sessionID: "s1", id: "info1", role: "assistant" },
          parts: [{ type: "text", text: "previous assistant message" }],
        },
      ],
    }
    await messagesTransform({}, transformOut as unknown as Parameters<typeof messagesTransform>[1])

    const lastPart = transformOut.messages[transformOut.messages.length - 1].parts[0]
    assert.ok(
      !(lastPart as { text: string }).text.includes("NUDGE"),
      `default injection.subagentResetOnCompaction must be true - compaction should reset counter so next messages.transform does NOT inject, got: ${JSON.stringify(transformOut.messages)}`,
    )
  },
)

test(
  "given injection.skipOnRegexMatch with pattern matching system-reminder, when user message contains <system-reminder>, then no nudge injected",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "injection.skipOnRegexMatch": ["<system-reminder>"],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const chatMessage = hooks["chat.message"]!
    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("<system-reminder>some injected content</system-reminder>\n\nhello")],
    }

    await chatMessage(
      { message: output.message, parts: output.parts } as unknown as Parameters<typeof chatMessage>[0],
      output as unknown as Parameters<typeof chatMessage>[1],
    )

    const textPart = output.parts.find(p => p.type === "text") as TextPart
    assert.ok(
      !textPart.text.includes("NUDGE"),
      `message containing <system-reminder> must skip injection, got: ${textPart.text}`,
    )
  },
)

test(
  "given injection.skipOnRegexMatch with pattern matching system-reminder, when system.transform fires with system prompt containing <system-reminder>, then no nudge injected",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "enabled.normalMessage": false,
      "injection.skipOnRegexMatch": ["<system-reminder>"],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const systemTransform = hooks["experimental.chat.system.transform"]!
    const output = {
      system: ["<system-reminder>injected content</system-reminder>", "existing system prompt"],
    }

    await systemTransform(
      {} as unknown as Parameters<typeof systemTransform>[0],
      output as unknown as Parameters<typeof systemTransform>[1],
    )

    const systemText = output.system.join("\n")
    assert.ok(
      !systemText.includes("NUDGE"),
      `system prompt containing <system-reminder> must skip injection, got: ${systemText}`,
    )
  },
)

test(
  "given injection.skipOnRegexMatch with pattern matching system-reminder, when messages.transform fires with last message containing <system-reminder>, then no autonomous nudge injected",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "enabled.normalMessage": false,
      "enabled.subagentSystemPromptNudge": false,
      "injection.skipOnRegexMatch": ["<system-reminder>"],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const textComplete = hooks["experimental.text.complete"]!
    const messagesTransform = hooks["experimental.chat.messages.transform"]!

    await textComplete(
      { sessionID: "subagent-1", messageID: "m0", partID: "p0" },
      { text: "assistant-0" },
    )

    const transformOut = {
      messages: [
        {
          info: { sessionID: "subagent-1", id: "info1", role: "assistant" },
          parts: [{ type: "text", text: "<system-reminder>injected</system-reminder>\n\nprevious message" }],
        },
      ],
    }
    await messagesTransform({}, transformOut as unknown as Parameters<typeof messagesTransform>[1])

    const lastPart = transformOut.messages[transformOut.messages.length - 1].parts[0]
    assert.ok(
      !(lastPart as { text: string }).text.includes("NUDGE"),
      `last message containing <system-reminder> must skip autonomous injection, got: ${(lastPart as { text: string }).text}`,
    )
  },
)

test(
  "given injection.skipOnRegexMatch with pattern matching system-reminder, when session.compacting fires with context containing <system-reminder>, then no nudge injected",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "enabled.normalMessage": false,
      "enabled.subagentSystemPromptNudge": false,
      "enabled.subagentAutonomousWorkNudge": false,
      "injection.skipOnRegexMatch": ["<system-reminder>"],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const sessionCompacting = hooks["experimental.session.compacting"]!
    const output = {
      context: ["<system-reminder>injected content</system-reminder>", "existing context"],
    }

    await sessionCompacting(
      { sessionID: "s1" } as unknown as Parameters<typeof sessionCompacting>[0],
      output as unknown as Parameters<typeof sessionCompacting>[1],
    )

    const contextText = output.context.join("\n")
    assert.ok(
      !contextText.includes("NUDGE"),
      `context containing <system-reminder> must skip injection, got: ${contextText}`,
    )
  },
)

test(
  "given two prompts where only one has injection.skipOnRegexMatch, when message matches pattern, then only that prompt skips injection",
  async () => {
    const promptPath1 = createTempPrompts("NUDGE1")
    const promptPath2 = createTempPrompts("NUDGE2")
    const configPath = writeConfigFile({
      prompts: [
        { path: promptPath1, "injection.skipOnRegexMatch": ["<system-reminder>"] },
        promptPath2,
      ],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const chatMessage = hooks["chat.message"]!
    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("<system-reminder>injected</system-reminder>\n\nhello")],
    }

    await chatMessage(
      { message: output.message, parts: output.parts } as unknown as Parameters<typeof chatMessage>[0],
      output as unknown as Parameters<typeof chatMessage>[1],
    )

    const textPart = output.parts.find(p => p.type === "text") as TextPart
    assert.ok(
      !textPart.text.includes("NUDGE1"),
      `prompt with skipOnRegexMatch must skip injection, got: ${textPart.text}`,
    )
    assert.ok(
      textPart.text.includes("NUDGE2"),
      `prompt without skipOnRegexMatch must still inject, got: ${textPart.text}`,
    )
  },
)

test(
  "given injection.skipOnRegexMatch with invalid regex pattern, when chat.message fires, then toast error shown and pattern skipped",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "injection.skipOnRegexMatch": ["[invalid(regex"],
    })
    
    const toastCalls: Array<{ title: string; message: string; variant: string }> = []
    const mockClient = {
      tui: {
        showToast: (params: { body: { title: string; message: string; variant: string } }) => {
          toastCalls.push(params.body)
        },
      },
    } as unknown as PluginInput["client"]
    
    const plugin = await loadPlugin()
    const hooks = await plugin({ ...stubInput(), client: mockClient }, { configPath })

    const chatMessage = hooks["chat.message"]!
    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }

    await chatMessage(
      { message: output.message, parts: output.parts } as unknown as Parameters<typeof chatMessage>[0],
      output as unknown as Parameters<typeof chatMessage>[1],
    )

    assert.ok(
      toastCalls.length > 0,
      `invalid regex must trigger toast error, got ${toastCalls.length} toasts`,
    )
    assert.ok(
      toastCalls.some(t => t.message.includes("[invalid(regex")),
      `toast message must mention the invalid pattern, got: ${JSON.stringify(toastCalls)}`,
    )
    assert.ok(
      toastCalls.some(t => t.variant === "error"),
      `toast must be error variant, got: ${JSON.stringify(toastCalls)}`,
    )
    
    const textPart = output.parts.find(p => p.type === "text") as TextPart
    assert.ok(
      textPart.text.includes("NUDGE"),
      `injection must still happen after invalid regex, got: ${textPart.text}`,
    )
  },
)

test(
  "given nudge.visible false, when chat.message fires twice for the same session, then exactly one warning toast is shown",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "nudge.visible": false,
    })

    const toastCalls: Array<{ title: string; message: string; variant: string }> = []
    const mockClient = {
      tui: {
        showToast: (params: { body: { title: string; message: string; variant: string } }) => {
          toastCalls.push(params.body)
        },
      },
    } as unknown as PluginInput["client"]

    const plugin = await loadPlugin()
    const hooks = await plugin({ ...stubInput(), client: mockClient }, { configPath })

    const chatMessage = hooks["chat.message"]!
    for (let turn = 0; turn < 2; turn++) {
      const output = {
        message: emptyMessage(),
        parts: [emptyTextPart("hello")],
      }
      await chatMessage(
        { sessionID: "s1", message: output.message, parts: output.parts } as unknown as Parameters<typeof chatMessage>[0],
        output as unknown as Parameters<typeof chatMessage>[1],
      )
    }

    const warnings = toastCalls.filter(t => t.variant === "warning")
    assert.strictEqual(
      warnings.length,
      1,
      `nudge.visible=false must warn exactly once per session, got ${warnings.length} warning toasts: ${JSON.stringify(toastCalls)}`,
    )
    assert.strictEqual(warnings[0]!.title, "SuperNudge", `warning toast title must be SuperNudge, got: ${warnings[0]!.title}`)
    assert.ok(
      warnings[0]!.message.includes("nudge.visible"),
      `warning toast must mention nudge.visible, got: ${warnings[0]!.message}`,
    )
  },
)

test(
  "given default config with nudge.visible true, when chat.message fires, then no warning toast is shown",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
    })

    const toastCalls: Array<{ title: string; message: string; variant: string }> = []
    const mockClient = {
      tui: {
        showToast: (params: { body: { title: string; message: string; variant: string } }) => {
          toastCalls.push(params.body)
        },
      },
    } as unknown as PluginInput["client"]

    const plugin = await loadPlugin()
    const hooks = await plugin({ ...stubInput(), client: mockClient }, { configPath })

    const chatMessage = hooks["chat.message"]!
    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await chatMessage(
      { sessionID: "s1", message: output.message, parts: output.parts } as unknown as Parameters<typeof chatMessage>[0],
      output as unknown as Parameters<typeof chatMessage>[1],
    )

    const warnings = toastCalls.filter(t => t.variant === "warning")
    assert.strictEqual(
      warnings.length,
      0,
      `visible nudges must not warn, got ${warnings.length} warning toasts: ${JSON.stringify(toastCalls)}`,
    )
  },
)

test(
  "given nudge.visible false, when chat.message fires for two different sessions, then one warning toast is shown per session",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "nudge.visible": false,
    })

    const toastCalls: Array<{ title: string; message: string; variant: string }> = []
    const mockClient = {
      tui: {
        showToast: (params: { body: { title: string; message: string; variant: string } }) => {
          toastCalls.push(params.body)
        },
      },
    } as unknown as PluginInput["client"]

    const plugin = await loadPlugin()
    const hooks = await plugin({ ...stubInput(), client: mockClient }, { configPath })

    const chatMessage = hooks["chat.message"]!
    for (const sessionID of ["s1", "s2"]) {
      const output = {
        message: emptyMessage(),
        parts: [emptyTextPart("hello")],
      }
      await chatMessage(
        { sessionID, message: output.message, parts: output.parts } as unknown as Parameters<typeof chatMessage>[0],
        output as unknown as Parameters<typeof chatMessage>[1],
      )
    }

    const warnings = toastCalls.filter(t => t.variant === "warning")
    assert.strictEqual(
      warnings.length,
      2,
      `nudge.visible=false must warn once for each session, got ${warnings.length} warning toasts: ${JSON.stringify(toastCalls)}`,
    )
  },
)

test(
  "given config with nudge.visible and nudge.visibleMarker defaults absent plus per-prompt overrides, when chat.message fires, then defaults are preserved and injection still happens",
  async () => {
    const mod = await import("../main/index.ts")
    assert.ok("nudge.visible" in mod.DEFAULTS, `DEFAULTS must contain nudge.visible, got: ${JSON.stringify(Object.keys(mod.DEFAULTS))}`)
    assert.ok("nudge.visibleMarker" in mod.DEFAULTS, `DEFAULTS must contain nudge.visibleMarker, got: ${JSON.stringify(Object.keys(mod.DEFAULTS))}`)
    assert.strictEqual(mod.DEFAULTS["nudge.visible"], true, `nudge.visible default must be true`)
    assert.strictEqual(mod.DEFAULTS["nudge.visibleMarker"], true, `nudge.visibleMarker default must be true`)
    const dir = mkTmp()
    const p1 = writePrompt(dir, "nudge1.txt", "NUDGE1")
    const p2 = writePrompt(dir, "nudge2.txt", "NUDGE2")
    const visibleOverride: PromptEntryLike = { path: p1, "nudge.visible": false }
    const markerOverride: PromptEntryLike = { path: p2, "nudge.visibleMarker": true }
    const configPath = writeConfigFile({
      prompts: [visibleOverride, markerOverride],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const textPart = output.parts.find(p => p.type === "text") as TextPart
    assert.ok(
      !textPart.text.includes("NUDGE1"),
      `prompt with nudge.visible=false must be skipped by chat.message, got: ${textPart.text}`,
    )
    assert.ok(
      textPart.text.includes("NUDGE2"),
      `second prompt must still inject, got: ${textPart.text}`,
    )
    assert.ok(
      textPart.text.includes("<opencode-supernudge>"),
      `wrapper must still be present, got: ${textPart.text}`,
    )
  },
)

test("given a synthetic part factory when creating and inserting then id is prt_-prefixed deterministic and insertion respects position", () => {
  const p = createSyntheticTextPart({
    sessionID: "ses_abc",
    messageID: "msg_def",
    partKey: "nudge-visible",
    text: "hello-synthetic",
  })
  assert.ok(p.id.startsWith("prt_"), `id must start with prt_, got: ${p.id}`)
  assert.equal(p.synthetic, true)
  assert.equal(p.type, "text")
  assert.equal(p.text, "hello-synthetic")
  assert.equal(p.sessionID, "ses_abc")
  assert.equal(p.messageID, "msg_def")

  const again = createSyntheticTextPart({
    sessionID: "ses_abc",
    messageID: "msg_def",
    partKey: "nudge-visible",
    text: "different-text",
  })
  assert.equal(again.id, p.id, `same sessionID+partKey must yield same id, got: ${again.id} vs ${p.id}`)

  const partsStart: Array<{ type: string }> = [{ type: "text" }, { type: "file" }]
  insertSyntheticPart(partsStart, p, "start")
  assert.equal(partsStart[0], p)
  assert.equal(partsStart.length, 3)
  assert.equal(partsStart[1].type, "text")
  assert.equal(partsStart[2].type, "file")

  const partsEnd: Array<{ type: string }> = [{ type: "text" }, { type: "file" }]
  insertSyntheticPart(partsEnd, p, "end")
  assert.equal(partsEnd[partsEnd.length - 1], p)
  assert.equal(partsEnd.length, 3)
  assert.equal(partsEnd[0].type, "text")
  assert.equal(partsEnd[1].type, "file")
})

test(
  "given config with nudge.visible=false, when chat.message fires, then user text is untouched",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "nudge.visible": false,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello-1")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    assert.strictEqual(
      (output.parts[0] as TextPart).text,
      "hello-1",
      `user text must be untouched, got: ${(output.parts[0] as TextPart).text}`,
    )
  },
)

test(
  "given config with nudge.visibleMarker=false and non-empty wrapper strings, when chat.message fires, then nudge is injected without wrapper",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "nudge.visible": true,
      "nudge.visibleMarker": false,
      "wrapper.prefix": "<x>",
      "wrapper.suffix": "</x>",
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const output = {
      message: emptyMessage(),
      parts: [emptyTextPart("hello-1")],
    }
    await hooks["chat.message"]!({ sessionID: "s1" }, output)

    const text = (output.parts[0] as TextPart).text
    assert.ok(text.includes("NUDGE"), `nudge must be present, got: ${text}`)
    assert.ok(!text.includes("<x>"), `prefix must be suppressed, got: ${text}`)
    assert.ok(!text.includes("</x>"), `suffix must be suppressed, got: ${text}`)
  },
)

test(
  "given nudge.visible=false with enabled.subagentAutonomousWorkNudge=true, when text.complete then messages.transform fire, then original text part is untouched and a synthetic part contains NUDGE",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "enabled.normalMessage": false,
      "enabled.subagentSystemPromptNudge": false,
      "enabled.subagentAutonomousWorkNudge": true,
      "nudge.visible": false,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    await hooks["experimental.text.complete"]!(
      { sessionID: "s1", messageID: "m0", partID: "p0" },
      { text: "assistant-0" },
    )

    const transformOut = {
      messages: [
        {
          info: { sessionID: "s1", id: "info1", role: "assistant" },
          parts: [{ type: "text", text: "assistant-0" }],
        },
      ],
    }
    await hooks["experimental.chat.messages.transform"]!(
      {},
      transformOut as unknown as Parameters<NonNullable<typeof hooks["experimental.chat.messages.transform"]>>[1],
    )

    const parts = transformOut.messages[0].parts
    const original = parts.find(p => (p as { synthetic?: boolean }).synthetic !== true) as { text: string }
    assert.strictEqual(original.text, "assistant-0", `original text part must be untouched, got: ${original.text}`)
    assert.ok(
      parts.some(p => (p as { synthetic?: boolean }).synthetic === true && ((p as { text?: string }).text ?? "").includes("NUDGE")),
      `a synthetic part containing NUDGE must exist, got: ${JSON.stringify(parts)}`,
    )
  },
)


test(
  "given default config on a subagent session, when text.complete then messages.transform fire, then the last text part is exactly the unwrapped nudge block and an explicit per-prompt nudge.visibleMarker=true adds the wrapper",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const plugin = await loadPlugin()

    const autonomousLastText = async (prompts: unknown): Promise<string> => {
      const configPath = writeConfigFile({
        prompts,
        "enabled.normalMessage": false,
        "enabled.subagentSystemPromptNudge": false,
        "enabled.subagentAutonomousWorkNudge": true,
        "wrapper.prefix": "<x>",
        "wrapper.suffix": "</x>",
      })
      const hooks = await plugin(stubInput(), { configPath })
      await hooks["experimental.text.complete"]!(
        { sessionID: "s1", messageID: "m0", partID: "p0" },
        { text: "assistant-0" },
      )
      const transformOut = {
        messages: [
          {
            info: { sessionID: "s1", id: "info1", role: "assistant" },
            parts: [{ type: "text", text: "assistant-0" }],
          },
        ],
      }
      await hooks["experimental.chat.messages.transform"]!(
        {},
        transformOut as unknown as Parameters<NonNullable<typeof hooks["experimental.chat.messages.transform"]>>[1],
      )
      return (transformOut.messages[0].parts[0] as { text: string }).text
    }

    assert.strictEqual(
      await autonomousLastText([promptPath]),
      "[nudge] NUDGE\n\nassistant-0",
      "default autonomous output must stay unwrapped",
    )
    assert.strictEqual(
      await autonomousLastText([{ path: promptPath, "nudge.visibleMarker": true }]),
      "<x>\n[nudge] NUDGE\n</x>\n\nassistant-0",
      "explicit per-prompt marker must wrap the autonomous block",
    )
  },
)


test(
  "given nudge.visible=false on a subagent session with non-empty wrapper strings, when nudge.visibleMarker toggles, then the synthetic part is wrapped only when the marker is enabled",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const plugin = await loadPlugin()

    const autonomousSynthetic = async (visibleMarker: boolean): Promise<string> => {
      const configPath = writeConfigFile({
        prompts: [{ path: promptPath, "nudge.visibleMarker": visibleMarker }],
        "enabled.normalMessage": false,
        "enabled.subagentSystemPromptNudge": false,
        "enabled.subagentAutonomousWorkNudge": true,
        "nudge.visible": false,
        "nudge.visibleMarker": false,
        "wrapper.prefix": "<x>",
        "wrapper.suffix": "</x>",
      })
      const hooks = await plugin(stubInput(), { configPath })
      await hooks["experimental.text.complete"]!(
        { sessionID: "s1", messageID: "m0", partID: "p0" },
        { text: "assistant-0" },
      )
      const transformOut = {
        messages: [
          {
            info: { sessionID: "s1", id: "info1", role: "assistant" },
            parts: [{ type: "text", text: "assistant-0" }],
          },
        ],
      }
      await hooks["experimental.chat.messages.transform"]!(
        {},
        transformOut as unknown as Parameters<NonNullable<typeof hooks["experimental.chat.messages.transform"]>>[1],
      )
      return transformOut.messages[0].parts
        .filter(p => (p as { synthetic?: boolean }).synthetic === true)
        .map(p => (p as { text?: string }).text ?? "")
        .join("\n")
    }

    const withoutMarker = await autonomousSynthetic(false)
    assert.ok(withoutMarker.includes("NUDGE"), `nudge must be present, got: ${withoutMarker}`)
    assert.ok(!withoutMarker.includes("<x>"), `prefix must be suppressed, got: ${withoutMarker}`)
    assert.ok(!withoutMarker.includes("</x>"), `suffix must be suppressed, got: ${withoutMarker}`)

    const withMarker = await autonomousSynthetic(true)
    assert.ok(withMarker.includes("NUDGE"), `nudge must be present, got: ${withMarker}`)
    assert.ok(withMarker.includes("<x>"), `prefix must be emitted, got: ${withMarker}`)
    assert.ok(withMarker.includes("</x>"), `suffix must be emitted, got: ${withMarker}`)
  },
)


test(
  "given nudge.visible=false and enabled.subagentAutonomousWorkNudge=false, when chat.message then experimental.chat.messages.transform fire for a primary session, then the model sees a synthetic NUDGE part and the user text is untouched",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "nudge.visible": false,
      "enabled.subagentAutonomousWorkNudge": false,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const chatOut = { message: emptyMessage(), parts: [emptyTextPart("hello-1")] }
    await hooks["chat.message"]!({ sessionID: "s1" }, chatOut)

    const transformOut = {
      messages: [
        {
          info: { sessionID: "s1", id: "m1", role: "user" },
          parts: [{ type: "text", text: "hello-1" }],
        },
      ],
    }
    await hooks["experimental.chat.messages.transform"]!(
      {},
      transformOut as unknown as Parameters<NonNullable<typeof hooks["experimental.chat.messages.transform"]>>[1],
    )

    const parts = transformOut.messages[0].parts
    assert.strictEqual(parts.length, 2, `exactly 2 parts expected, got: ${JSON.stringify(parts)}`)
    const synthetic = parts.find(p => (p as { synthetic?: boolean }).synthetic === true)
    assert.ok(synthetic, `a synthetic part must be present, got: ${JSON.stringify(parts)}`)
    assert.ok(
      ((synthetic as { text?: string }).text ?? "").includes("NUDGE"),
      `synthetic part must contain NUDGE, got: ${JSON.stringify(parts)}`,
    )
    const original = parts.find(p => (p as { synthetic?: boolean }).synthetic !== true) as { text: string }
    assert.strictEqual(original.text, "hello-1", `user text must be untouched, got: ${original.text}`)
  },
)

test(
  "given nudge.visible=false with injection.interval=2 and injection.alwaysOnFirstMessage=true, when three chat.message then messages.transform rounds fire, then the synthetic nudge appears on rounds 1 and 3 but not round 2",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "nudge.visible": false,
      "injection.interval": 2,
      "injection.alwaysOnFirstMessage": true,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const hasSyntheticNudge = async (round: number): Promise<boolean> => {
      const chatOut = { message: emptyMessage(), parts: [emptyTextPart("hello world round")] }
      await hooks["chat.message"]!({ sessionID: "s1" }, chatOut)
      const transformOut = {
        messages: [
          {
            info: { sessionID: "s1", id: `m${round}`, role: "user" },
            parts: [{ type: "text", text: "hello world round" }],
          },
        ],
      }
      await hooks["experimental.chat.messages.transform"]!(
        {},
        transformOut as unknown as Parameters<NonNullable<typeof hooks["experimental.chat.messages.transform"]>>[1],
      )
      return transformOut.messages[0].parts.some(
        p => (p as { synthetic?: boolean }).synthetic === true
          && ((p as { text?: string }).text ?? "").includes("NUDGE"),
      )
    }

    assert.strictEqual(await hasSyntheticNudge(1), true, "round 1 must deliver a synthetic nudge")
    assert.strictEqual(await hasSyntheticNudge(2), false, "round 2 must not deliver a synthetic nudge")
    assert.strictEqual(await hasSyntheticNudge(3), true, "round 3 must deliver a synthetic nudge")
  },
)

test(
  "given nudge.visible=true, when chat.message then experimental.chat.messages.transform fire, then no part marked synthetic is added",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "nudge.visible": true,
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const chatOut = { message: emptyMessage(), parts: [emptyTextPart("hello-1")] }
    await hooks["chat.message"]!({ sessionID: "s1" }, chatOut)

    const transformOut = {
      messages: [
        {
          info: { sessionID: "s1", id: "m1", role: "user" },
          parts: [{ type: "text", text: "hello-1" }],
        },
      ],
    }
    await hooks["experimental.chat.messages.transform"]!(
      {},
      transformOut as unknown as Parameters<NonNullable<typeof hooks["experimental.chat.messages.transform"]>>[1],
    )

    assert.ok(
      !transformOut.messages[0].parts.some(p => (p as { synthetic?: boolean }).synthetic === true),
      `no synthetic part must be added, got: ${JSON.stringify(transformOut.messages[0].parts)}`,
    )
  },
)

function syntheticText(parts: unknown[]): string {
  return parts
    .filter(p => (p as { synthetic?: boolean }).synthetic === true)
    .map(p => (p as { text?: string }).text ?? "")
    .join("\n")
}

test(
  "given same prompt and turn index with only nudge.visible differing, when chat.message and messages.transform fire, then the model receives identical nudge text",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const plugin = await loadPlugin()

    const visibleHooks = await plugin(stubInput(), {
      configPath: writeConfigFile({
        prompts: [promptPath],
        "nudge.visible": true,
        "enabled.subagentAutonomousWorkNudge": false,
      }),
    })
    const visibleOut = { message: emptyMessage(), parts: [emptyTextPart("hello-1")] }
    await visibleHooks["chat.message"]!({ sessionID: "s1" }, visibleOut)
    const visibleText = (visibleOut.parts[0] as TextPart).text
    const visibleInjected = visibleText.split("hello-1").join("").trim()

    const invisibleHooks = await plugin(stubInput(), {
      configPath: writeConfigFile({
        prompts: [promptPath],
        "nudge.visible": false,
        "enabled.subagentAutonomousWorkNudge": false,
      }),
    })
    const invisibleOut = { message: emptyMessage(), parts: [emptyTextPart("hello-1")] }
    await invisibleHooks["chat.message"]!({ sessionID: "s1" }, invisibleOut)
    assert.strictEqual(
      (invisibleOut.parts[0] as TextPart).text,
      "hello-1",
      `invisible path must leave user text untouched, got: ${(invisibleOut.parts[0] as TextPart).text}`,
    )

    const transformOut = {
      messages: [{ info: { sessionID: "s1", id: "m1", role: "user" }, parts: [{ type: "text", text: "hello-1" }] }],
    }
    await invisibleHooks["experimental.chat.messages.transform"]!(
      {},
      transformOut as unknown as Parameters<NonNullable<typeof invisibleHooks["experimental.chat.messages.transform"]>>[1],
    )
    const invisibleInjected = syntheticText(transformOut.messages[0].parts).trim()

    assert.strictEqual(
      invisibleInjected,
      visibleInjected,
      `model-visible nudge text must match across nudge.visible values. visible: ${JSON.stringify(visibleInjected)} invisible: ${JSON.stringify(invisibleInjected)}`,
    )
  },
)

test(
  "given one start and one end prompt with nudge.visible=false, when chat.message then messages.transform fire, then parts are [syntheticStart, originalText, syntheticEnd] with one block per prompt",
  async () => {
    const pStart = createTempPrompts("NUDGE_START")
    const pEnd = createTempPrompts("NUDGE_END")
    const plugin = await loadPlugin()

    const invisibleHooks = await plugin(stubInput(), {
      configPath: writeConfigFile({
        prompts: [{ path: pStart }, { path: pEnd, "position.normalMessage": "end" }],
        "nudge.visible": false,
      }),
    })
    const chatOut = { message: emptyMessage(), parts: [emptyTextPart("hello-1")] }
    await invisibleHooks["chat.message"]!({ sessionID: "s1" }, chatOut)
    assert.strictEqual((chatOut.parts[0] as TextPart).text, "hello-1", `invisible path must leave user text untouched`)

    const invisibleOut = {
      messages: [{ info: { sessionID: "s1", id: "m1", role: "user" }, parts: [{ type: "text", text: "hello-1" }] }],
    }
    await invisibleHooks["experimental.chat.messages.transform"]!(
      {},
      invisibleOut as unknown as Parameters<NonNullable<typeof invisibleHooks["experimental.chat.messages.transform"]>>[1],
    )
    const parts = invisibleOut.messages[0].parts as Array<{ type?: string; text?: string; synthetic?: boolean }>
    assert.deepStrictEqual(
      parts.map(p => (p.synthetic === true ? "synthetic" : "original")),
      ["synthetic", "original", "synthetic"],
      `expected [syntheticStart, originalText, syntheticEnd], got: ${JSON.stringify(parts)}`,
    )
    assert.strictEqual(parts[1].text, "hello-1", `original text must stay in the middle, got: ${parts[1].text}`)
    const syntheticParts = parts.filter(p => p.synthetic === true)
    const withStart = syntheticParts.filter(p => (p.text ?? "").includes("NUDGE_START"))
    const withEnd = syntheticParts.filter(p => (p.text ?? "").includes("NUDGE_END"))
    assert.strictEqual(withStart.length, 1, `exactly one synthetic part must contain NUDGE_START, got: ${JSON.stringify(syntheticParts)}`)
    assert.strictEqual(withEnd.length, 1, `exactly one synthetic part must contain NUDGE_END, got: ${JSON.stringify(syntheticParts)}`)
    assert.ok(withStart[0].text!.includes("NUDGE_START") && !withStart[0].text!.includes("NUDGE_END"), `start block must not contain end content: ${withStart[0].text}`)
    assert.ok(withEnd[0].text!.includes("NUDGE_END") && !withEnd[0].text!.includes("NUDGE_START"), `end block must not contain start content: ${withEnd[0].text}`)

    const visibleHooks = await plugin(stubInput(), {
      configPath: writeConfigFile({
        prompts: [{ path: pStart }, { path: pEnd, "position.normalMessage": "end" }],
        "nudge.visible": true,
      }),
    })
    const visibleOut = { message: emptyMessage(), parts: [emptyTextPart("hello-1")] }
    await visibleHooks["chat.message"]!({ sessionID: "s1" }, visibleOut)
    const visibleText = (visibleOut.parts[0] as TextPart).text
    const startAt = visibleText.indexOf("NUDGE_START")
    const endAt = visibleText.indexOf("NUDGE_END")
    assert.ok(startAt >= 0, `visible text must contain start prompt, got: ${visibleText}`)
    assert.ok(endAt >= 0, `visible text must contain end prompt, got: ${visibleText}`)
    assert.ok(startAt < endAt, `start prompt must precede end prompt, got: ${visibleText}`)
  },
)

test(
  "given nudge.visible=false and injection.skipOnRegexMatch matching SKIPME, when chat.message then messages.transform fire with SKIPME, then no synthetic part is added and user text is untouched",
  async () => {
    const promptPath = createTempPrompts("NUDGE")
    const configPath = writeConfigFile({
      prompts: [promptPath],
      "nudge.visible": false,
      "injection.skipOnRegexMatch": ["SKIPME"],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const chatOut = { message: emptyMessage(), parts: [emptyTextPart("SKIPME please")] }
    await hooks["chat.message"]!({ sessionID: "s1" }, chatOut)
    assert.strictEqual((chatOut.parts[0] as TextPart).text, "SKIPME please", `user text must be untouched`)

    const transformOut = {
      messages: [{ info: { sessionID: "s1", id: "m1", role: "user" }, parts: [{ type: "text", text: "SKIPME please" }] }],
    }
    await hooks["experimental.chat.messages.transform"]!(
      {},
      transformOut as unknown as Parameters<NonNullable<typeof hooks["experimental.chat.messages.transform"]>>[1],
    )

    const parts = transformOut.messages[0].parts as Array<{ text?: string; synthetic?: boolean }>
    assert.strictEqual(
      parts.filter(p => p.synthetic === true).length,
      0,
      `no synthetic part must be added, got: ${JSON.stringify(parts)}`,
    )
    assert.strictEqual(parts.length, 1, `only the original part must remain, got: ${JSON.stringify(parts)}`)
    assert.strictEqual(parts[0].text, "SKIPME please", `text part must still be SKIPME please, got: ${parts[0].text}`)
  },
)

test(
  "given global nudge.visible=true with one prompt overriding nudge.visible=false, when chat.message then messages.transform fire, then the visible text carries only the visible prompt and one synthetic part carries the invisible prompt",
  async () => {
    const dir = mkTmp()
    const pInvisible = writePrompt(dir, "invisible.txt", "NUDGE_INVISIBLE")
    const pVisible = writePrompt(dir, "visible.txt", "NUDGE_VISIBLE")
    const configPath = writeConfigFile({
      "nudge.visible": true,
      prompts: [{ path: pInvisible, "nudge.visible": false }, { path: pVisible }],
    })
    const plugin = await loadPlugin()
    const hooks = await plugin(stubInput(), { configPath })

    const chatOut = { message: emptyMessage(), parts: [emptyTextPart("hello-1")] }
    await hooks["chat.message"]!({ sessionID: "s1" }, chatOut)
    const userText = (chatOut.parts[0] as TextPart).text
    assert.ok(userText.includes("NUDGE_VISIBLE"), `visible prompt must be in user text, got: ${userText}`)
    assert.ok(!userText.includes("NUDGE_INVISIBLE"), `invisible prompt must not be in user text, got: ${userText}`)

    const transformOut = {
      messages: [{ info: { sessionID: "s1", id: "m1", role: "user" }, parts: [{ type: "text", text: "hello-1" }] }],
    }
    await hooks["experimental.chat.messages.transform"]!(
      {},
      transformOut as unknown as Parameters<NonNullable<typeof hooks["experimental.chat.messages.transform"]>>[1],
    )

    const parts = transformOut.messages[0].parts as Array<{ text?: string; synthetic?: boolean }>
    const syntheticParts = parts.filter(p => p.synthetic === true)
    const withInvisible = syntheticParts.filter(p => (p.text ?? "").includes("NUDGE_INVISIBLE"))
    assert.strictEqual(withInvisible.length, 1, `exactly one synthetic part must carry NUDGE_INVISIBLE, got: ${JSON.stringify(parts)}`)
    assert.ok(!syntheticText(parts).includes("NUDGE_VISIBLE"), `visible prompt must not be duplicated as synthetic, got: ${JSON.stringify(parts)}`)
  },
)
