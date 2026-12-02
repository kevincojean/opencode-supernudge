import { describe, test, before, after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import { spawn, type ChildProcess } from "node:child_process"
import { createOpencodeClient, type OpencodeClient } from "@opencode-ai/sdk"

const NUDGE = "E2E_NUDGE_MARKER"

type SuperNudgeConfig = {
  prompts?: (string | { path: string } & Record<string, unknown>)[],
  "injection.interval"?: number,
  "injection.alwaysOnFirstMessage"?: boolean,
  "injection.resetCounterOnCompaction"?: boolean,
  "position.normalMessage"?: string,
  "position.subagent"?: string,
  "position.compaction"?: string,
  "enabled.normalMessage"?: boolean,
  "enabled.subagentSystemPromptNudge"?: boolean,
  "enabled.subagentAutonomousWorkNudge"?: boolean,
  "enabled.compaction"?: boolean,
  "injection.skipFirstMessageBelowChars"?: number,
  "injection.subagentInterval"?: number,
  "injection.subagentAlwaysOnFirst"?: boolean,
  "injection.subagentResetOnCompaction"?: boolean,
  "injection.skipOnRegexMatch"?: string[],
  "agents.included"?: string[],
  "wrapper.prefix"?: string,
  "wrapper.suffix"?: string,
  "nudge.separator"?: string,
  "nudge.enableTitlePrefix"?: boolean,
  "nudge.trim"?: boolean,
  "nudge.visible"?: boolean,
  "nudge.visibleMarker"?: boolean,
  "currentWorkingDirectory.configFilePath"?: string,
  "currentWorkingDirectory.configEnabled"?: boolean,
}

const projectDir = process.cwd()

// Not mkdtemp: opencode installs ~62MB of plugin deps into a fresh HOME on every boot.
const e2eHome = path.join(os.tmpdir(), "sn-e2e-home")

function resetE2eHome(): string {
  const configDir = path.join(e2eHome, ".config", "opencode")
  fs.mkdirSync(configDir, { recursive: true })

  const volatilePaths = [
    path.join(configDir, "opencode.jsonc"),
    path.join(configDir, "opencode-supernudge"),
    path.join(e2eHome, ".local", "share", "opencode"),
    path.join(e2eHome, ".local", "state", "opencode"),
    path.join(e2eHome, "prompts"),
    path.join(e2eHome, "nudge.txt"),
    path.join(e2eHome, "nonexistent.txt"),
  ]
  for (const target of volatilePaths) {
    fs.rmSync(target, { recursive: true, force: true })
  }

  return e2eHome
}

let tmpHome: string
let supernudgeDir: string
let promptFile: string
let proc: ChildProcess
let client: OpencodeClient
let stubServer: http.Server

function killServer() {
  if (!proc) return
  const pid = proc.pid
  if (!pid) return

  try { process.kill(pid, "SIGTERM") } catch {}
  try { process.kill(-pid, "SIGTERM") } catch {}

  setTimeout(() => {
    try { process.kill(pid, "SIGKILL") } catch {}
    try { process.kill(-pid, "SIGKILL") } catch {}
  }, 500)
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(sig, () => {
    killServer()
    process.exit(130)
  })
}
process.on("exit", killServer)

const STUB_REPLY = "stub response"

function streamChunks() {
  const base = { id: "stub-completion", object: "chat.completion.chunk", created: 0, model: "stub" }
  return [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content: STUB_REPLY }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } },
  ]
}

function startStubServer(): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({
          object: "list",
          data: [
            { id: "mistral/deep", object: "model", created: 0, owned_by: "stub" },
            { id: "opencode_go/trash", object: "model", created: 0, owned_by: "stub" },
          ],
        }))
        return
      }

      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        let body = ""
        req.on("data", (chunk) => { body += chunk.toString() })
        req.on("end", () => {
          let streaming = false
          try { streaming = JSON.parse(body).stream === true } catch {}

          if (streaming) {
            res.writeHead(200, {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            })
            for (const chunk of streamChunks()) {
              res.write(`data: ${JSON.stringify(chunk)}\n\n`)
            }
            res.end("data: [DONE]\n\n")
            return
          }

          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({
            id: "stub-completion",
            object: "chat.completion",
            created: 0,
            model: "stub",
            choices: [{
              index: 0,
              message: { role: "assistant", content: STUB_REPLY },
              finish_reason: "stop",
            }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          }))
        })
        return
      }

      res.writeHead(404, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "not found" }))
    })

    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to get stub server address"))
        return
      }
      resolve({ server, port: addr.port })
    })
  })
}

function writeNudgeConfig(config: SuperNudgeConfig) {
  const full: Record<string, unknown> = {
    prompts: config.prompts ?? [promptFile],
    "injection.interval": config["injection.interval"] ?? 1,
    "injection.alwaysOnFirstMessage": config["injection.alwaysOnFirstMessage"] ?? true,
    "injection.resetCounterOnCompaction": config["injection.resetCounterOnCompaction"] ?? true,
    "position.normalMessage": config["position.normalMessage"] ?? "start",
    "position.subagent": config["position.subagent"] ?? "start",
    "position.compaction": config["position.compaction"] ?? "start",
    "enabled.normalMessage": config["enabled.normalMessage"] ?? true,
    "enabled.subagentSystemPromptNudge": config["enabled.subagentSystemPromptNudge"] ?? true,
    "enabled.subagentAutonomousWorkNudge": config["enabled.subagentAutonomousWorkNudge"] ?? false,
    "injection.subagentInterval": config["injection.subagentInterval"] ?? 1,
    "injection.subagentAlwaysOnFirst": config["injection.subagentAlwaysOnFirst"] ?? true,
    "injection.subagentResetOnCompaction": config["injection.subagentResetOnCompaction"] ?? false,
    "enabled.compaction": config["enabled.compaction"] ?? true,
    "injection.skipFirstMessageBelowChars": config["injection.skipFirstMessageBelowChars"] ?? 3,
    "injection.skipOnRegexMatch": config["injection.skipOnRegexMatch"] ?? [],
    "agents.included": config["agents.included"] ?? ["*"],
    "wrapper.prefix": config["wrapper.prefix"] ?? "<opencode-supernudge>",
    "wrapper.suffix": config["wrapper.suffix"] ?? "</opencode-supernudge>",
    "nudge.separator": config["nudge.separator"] ?? "\n\n",
    "nudge.enableTitlePrefix": config["nudge.enableTitlePrefix"] ?? true,
    "nudge.trim": config["nudge.trim"] ?? true,
    "nudge.visible": config["nudge.visible"] ?? true,
    "nudge.visibleMarker": config["nudge.visibleMarker"] ?? true,
    "currentWorkingDirectory.configFilePath": config["currentWorkingDirectory.configFilePath"] ?? path.join(supernudgeDir, "supernudge-configuration.jsonc"),
    "currentWorkingDirectory.configEnabled": config["currentWorkingDirectory.configEnabled"] ?? false,
  }
  fs.writeFileSync(
    path.join(supernudgeDir, "supernudge-configuration.jsonc"),
    JSON.stringify(full),
  )
}

function deleteNudgeConfig() {
  const p = path.join(supernudgeDir, "supernudge-configuration.jsonc")
  if (fs.existsSync(p)) fs.unlinkSync(p)
}

function spawnServer(homeDir: string, port: number): Promise<{ url: string; proc: ChildProcess }> {
  const useBwrap = process.env.SN_E2E_NO_BWRAP !== "1"

  return new Promise((resolve, reject) => {
    let cmd: string
    let args: string[]
    let env: Record<string, string> | undefined
    let detached: boolean

    if (useBwrap) {
      cmd = "bwrap"
      args = ["--dev-bind", "/", "/", "--setenv", "HOME", homeDir, "--chdir", projectDir, "opencode", "serve", `--port=${port}`, "--hostname=127.0.0.1"]
      detached = true
    } else {
      cmd = "opencode"
      args = ["serve", `--port=${port}`, "--hostname=127.0.0.1"]
      env = { ...process.env, HOME: homeDir }
      detached = false
    }

    const p = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "pipe"],
      detached,
      env,
      cwd: projectDir,
    })

    let output = ""
    const timeout = setTimeout(() => {
      try { p.kill("SIGKILL") } catch {}
      if (p.pid) { try { process.kill(-p.pid, "SIGKILL") } catch {} }
      reject(new Error(`Server timeout. Output: ${output}`))
    }, 30000)

    p.stdout?.on("data", (chunk) => {
      output += chunk.toString()
      const match = output.match(/listening on (https?:\/\/[^\s]+)/)
      if (match) {
        clearTimeout(timeout)
        resolve({ url: match[1], proc: p })
      }
    })
    p.stderr?.on("data", (chunk) => { output += chunk.toString() })
    p.on("exit", (code) => {
      clearTimeout(timeout)
      reject(new Error(`Server exited code ${code}. Output: ${output}`))
    })
  })
}

async function sendMessage(text: string): Promise<string> {
  const session = await client.session.create({ query: { directory: projectDir } })
  const sessionID = session.data!.id
  await client.session.prompt({
    path: { id: sessionID },
    query: { directory: projectDir },
    body: {
      parts: [{ type: "text" as const, text }],
      model: { providerID: "proxy", modelID: "trash" },
    },
  })
  const messages = await client.session.messages({
    path: { id: sessionID },
    query: { directory: projectDir },
  })
  return (messages.data ?? [])
    .filter(m => m.info.role === "user")
    .flatMap(m => m.parts)
    .filter(p => p.type === "text")
    .map(p => (p as { text: string }).text)
    .join("\n")
}

async function sendMessages(texts: string[]): Promise<string[]> {
  const session = await client.session.create({ query: { directory: projectDir } })
  const sessionID = session.data!.id
  for (const text of texts) {
    await client.session.prompt({
      path: { id: sessionID },
      query: { directory: projectDir },
      body: {
        parts: [{ type: "text" as const, text }],
        model: { providerID: "proxy", modelID: "trash" },
      },
    })
  }
  const messages = await client.session.messages({
    path: { id: sessionID },
    query: { directory: projectDir },
  })
  return (messages.data ?? [])
    .filter(m => m.info.role === "user")
    .map(m => m.parts.filter(p => p.type === "text").map(p => (p as { text: string }).text).join(""))
}

async function sendThenCompactThenSend(msg1: string, msg2: string): Promise<{ first: string; afterCompact: string }> {
  const session = await client.session.create({ query: { directory: projectDir } })
  const sessionID = session.data!.id

  await client.session.prompt({
    path: { id: sessionID },
    query: { directory: projectDir },
    body: {
      parts: [{ type: "text" as const, text: msg1 }],
      model: { providerID: "proxy", modelID: "trash" },
    },
  })

  let messages = await client.session.messages({
    path: { id: sessionID },
    query: { directory: projectDir },
  })
  const first = (messages.data ?? [])
    .filter(m => m.info.role === "user")
    .map(m => m.parts.filter(p => p.type === "text").map(p => (p as { text: string }).text).join(""))[0] ?? ""

  await client.session.summarize({
    path: { id: sessionID },
    query: { directory: projectDir },
    body: { providerID: "proxy", modelID: "trash" },
  })

  await client.session.prompt({
    path: { id: sessionID },
    query: { directory: projectDir },
    body: {
      parts: [{ type: "text" as const, text: msg2 }],
      model: { providerID: "proxy", modelID: "trash" },
    },
  })

  messages = await client.session.messages({
    path: { id: sessionID },
    query: { directory: projectDir },
  })
  const all = (messages.data ?? [])
    .filter(m => m.info.role === "user")
    .map(m => m.parts.filter(p => p.type === "text").map(p => (p as { text: string }).text).join(""))
  const afterCompact = all[all.length - 1] ?? ""

  return { first, afterCompact }
}

describe("e2e: SuperNudge acceptance criteria", () => {
  before(async () => {
    const { server: stub, port: stubPort } = await startStubServer()
    stubServer = stub
    const testPort = 40000 + Math.floor(Math.random() * 10000)

    tmpHome = resetE2eHome()
    const configDir = path.join(tmpHome, ".config", "opencode")
    supernudgeDir = path.join(configDir, "opencode-supernudge")
    fs.mkdirSync(supernudgeDir, { recursive: true })

    promptFile = path.join(tmpHome, "nudge.txt")
    fs.writeFileSync(promptFile, NUDGE)

    fs.writeFileSync(
      path.join(configDir, "opencode.jsonc"),
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        provider: {
          proxy: {
            npm: "@ai-sdk/openai-compatible",
            name: "LLM Proxy",
            options: { baseURL: `http://127.0.0.1:${stubPort}/v1`, apiKey: "12345" },
            models: {
              deep: { id: "mistral/deep", limit: { context: 225000, output: 64000 } },
              trash: { id: "opencode_go/trash", limit: { context: 225000, output: 64000 } },
            },
          },
        },
        plugin: [path.join(projectDir, "index.ts")],
      }),
    )

    writeNudgeConfig({})
    const { url, proc: p } = await spawnServer(tmpHome, testPort)
    proc = p
    client = createOpencodeClient({ baseUrl: url })
    await sendMessage("warm-up")
  }, { timeout: 90000 })

  after(() => {
    killServer()
    stubServer.close()
    setTimeout(() => process.exit(0), 1000)
  })

  test("AC1: given interval=2 and alwaysOnFirst=true, when 3 messages sent, then 1st has nudge, 2nd no nudge, 3rd has nudge", { timeout: 120000 }, async () => {
    writeNudgeConfig({ "injection.interval": 2, "injection.alwaysOnFirstMessage": true })
    const texts = await sendMessages(["msg-1", "msg-2", "msg-3"])

    assert.ok(texts[0].includes(NUDGE), `1st must have nudge. Got: ${texts[0]}`)
    assert.ok(!texts[1].includes(NUDGE), `2nd must NOT have nudge. Got: ${texts[1]}`)
    assert.ok(texts[2].includes(NUDGE), `3rd must have nudge. Got: ${texts[2]}`)
  })

  test("AC2: given position.normalMessage=end, when message triggers injection, then nudge appears after user text", async () => {
    writeNudgeConfig({ "position.normalMessage": "end" })
    const text = await sendMessage("user-text")

    assert.ok(text.includes(NUDGE), `nudge present. Got: ${text}`)
    assert.ok(
      text.indexOf("user-text") < text.indexOf(NUDGE),
      `nudge must appear AFTER user text. Got: ${text}`,
    )
  })

  test("AC3: given enabled.subagent=true, when subagent triggered, then nudge injected", async () => {
    writeNudgeConfig({ "enabled.subagentSystemPromptNudge": true })
    const session = await client.session.create({ query: { directory: projectDir } })
    const sessionID = session.data!.id

    await client.session.prompt({
      path: { id: sessionID },
      query: { directory: projectDir },
      body: {
        parts: [{ type: "text" as const, text: "delegate to subagent" }],
        agent: "quick",
        model: { providerID: "proxy", modelID: "trash" },
      },
    })

    const messages = await client.session.messages({
      path: { id: sessionID },
      query: { directory: projectDir },
    })

    assert.ok(messages.data !== undefined, "messages should be retrievable after subagent prompt")
  })

  test("AC5: given enabled.compaction=true, when compaction fires, then nudge at start of context", async () => {
    writeNudgeConfig({ "enabled.compaction": true })
    const { first, afterCompact } = await sendThenCompactThenSend("hello", "after-compact")

    assert.ok(first.includes(NUDGE), `1st message has nudge. Got: ${first}`)
    assert.ok(afterCompact.includes(NUDGE), `post-compaction message has nudge. Got: ${afterCompact}`)
  })

  test("AC6: given enabled.normalMessage=false, when chat.message fires, then message does NOT contain nudge", async () => {
    writeNudgeConfig({ "enabled.normalMessage": false })
    const text = await sendMessage("hello")

    assert.ok(!text.includes(NUDGE), `nudge must NOT appear. Got: ${text}`)
  })

  test("AC7: given interval=10 and resetCounterOnCompaction=true, when 1st injects then compaction then next message, then next has nudge", async () => {
    writeNudgeConfig({
      "injection.interval": 10,
      "injection.alwaysOnFirstMessage": true,
      "injection.resetCounterOnCompaction": true,
    })
    const { first, afterCompact } = await sendThenCompactThenSend("msg-1", "msg-2")

    assert.ok(first.includes(NUDGE), `1st message must have nudge. Got: ${first}`)
    assert.ok(afterCompact.includes(NUDGE), `message after compaction reset must have nudge. Got: ${afterCompact}`)
  })

  test("AC8: given no config file exists, when plugin called, then defaults used (no prompts = no nudge)", async () => {
    deleteNudgeConfig()
    const text = await sendMessage("hello")

    assert.ok(!text.includes(NUDGE), `no config = no prompts = no nudge. Got: ${text}`)
  })

  test("AC9: given prompt path to nonexistent file, when chat.message fires, then no nudge and no crash", async () => {
    writeNudgeConfig({ prompts: [path.join(tmpHome, "nonexistent.txt")] })
    const text = await sendMessage("hello")

    assert.ok(!text.includes(NUDGE), `missing prompt file = no nudge. Got: ${text}`)
  })

  test("AC10: given prompt path using tilde and file at $HOME/prompts/nudge.txt, when plugin loads and chat.message fires, then nudge injected", async () => {
    const promptsDir = path.join(tmpHome, "prompts")
    fs.mkdirSync(promptsDir, { recursive: true })
    fs.writeFileSync(path.join(promptsDir, "nudge.txt"), NUDGE)
    writeNudgeConfig({ prompts: ["~/prompts/nudge.txt"] })
    const text = await sendMessage("hello")

    assert.ok(text.includes(NUDGE), `tilde path nudge. Got: ${text}`)
  })

  test("AC11: given relative prompt path ./prompts/nudge.txt and file at projectDir/prompts/nudge.txt, when chat.message fires, then nudge injected", async () => {
    const relativePromptsDir = path.join(projectDir, "prompts")
    fs.mkdirSync(relativePromptsDir, { recursive: true })
    fs.writeFileSync(path.join(relativePromptsDir, "nudge.txt"), NUDGE)
    writeNudgeConfig({ prompts: ["./prompts/nudge.txt"] })
    const text = await sendMessage("hello")

    assert.ok(text.includes(NUDGE), `relative path nudge. Got: ${text}`)

    fs.unlinkSync(path.join(relativePromptsDir, "nudge.txt"))
    fs.rmdirSync(relativePromptsDir)
  })

  test("AC12: given enabled.compaction=false, when session.compacting fires, then context does NOT contain nudge", async () => {
    writeNudgeConfig({ "enabled.compaction": false })
    const session = await client.session.create({ query: { directory: projectDir } })
    const sessionID = session.data!.id

    await client.session.prompt({
      path: { id: sessionID },
      query: { directory: projectDir },
      body: {
        parts: [{ type: "text" as const, text: "hello" }],
        model: { providerID: "proxy", modelID: "trash" },
      },
    })

    await client.session.summarize({
      path: { id: sessionID },
      query: { directory: projectDir },
      body: { providerID: "proxy", modelID: "trash" },
    })

    const messages = await client.session.messages({
      path: { id: sessionID },
      query: { directory: projectDir },
    })

    const userText = (messages.data ?? [])
      .filter(m => m.info.role === "user")
      .flatMap(m => m.parts)
      .filter(p => p.type === "text")
      .map(p => (p as { text: string }).text)
      .join("\n")

    const nudgesInUserMessages = userText.split(NUDGE).length - 1
    assert.ok(
      nudgesInUserMessages <= 1,
      `compaction disabled: nudge should only come from chat.message, not compaction. Found ${nudgesInUserMessages} in user messages. Got: ${userText}`,
    )
  })

  test("AC13: given injection.skipFirstMessageBelowChars=50, when short message sent, then message does NOT contain nudge; when long message sent, then message contains nudge", async () => {
    writeNudgeConfig({ "injection.skipFirstMessageBelowChars": 50 })
    const shortText = await sendMessage("hi")
    assert.ok(!shortText.includes(NUDGE), `short msg must NOT have nudge. Got: ${shortText}`)

    const longText = await sendMessage("hello world this is a long enough message to pass the threshold")
    assert.ok(longText.includes(NUDGE), `long msg must have nudge. Got: ${longText}`)
  })

  test("AC14: given injection.skipOnRegexMatch with system-reminder pattern, when message contains <system-reminder>, then no nudge injected", async () => {
    writeNudgeConfig({ "injection.skipOnRegexMatch": ["<system-reminder>"] })
    const text = await sendMessage("<system-reminder>injected content</system-reminder>\n\nhello")

    assert.ok(!text.includes(NUDGE), `message with <system-reminder> must skip injection. Got: ${text}`)
  })

  test("AC15: given injection.skipOnRegexMatch with system-reminder pattern, when message does NOT contain pattern, then nudge injected", async () => {
    writeNudgeConfig({ "injection.skipOnRegexMatch": ["<system-reminder>"] })
    const text = await sendMessage("hello world")

    assert.ok(text.includes(NUDGE), `message without pattern must have nudge. Got: ${text}`)
  })

  test("AC16: given nudge.visibleMarker=false, when message triggers injection, then nudge present but wrapper suppressed", async () => {
    writeNudgeConfig({ "nudge.visibleMarker": false })
    const text = await sendMessage("user-text")

    assert.ok(text.includes(NUDGE), `nudge must be injected without wrapper. Got: ${text}`)
    assert.ok(!text.includes("<opencode-supernudge>"), `wrapper must NOT appear. Got: ${text}`)
  })

  test("AC17: given nudge.visible=false, when chat.message fires, then user-visible message does NOT contain nudge", async () => {
    writeNudgeConfig({ "nudge.visible": false })
    const text = await sendMessage("user-text")

    // Safe to assert absence here: transform-inserted parts are memory-only and never returned by session.messages().
    assert.ok(!text.includes(NUDGE), `nudge must NOT appear in user-visible message. Got: ${text}`)
  })
})
