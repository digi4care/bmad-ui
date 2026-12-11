export type FakeAgentCapture = {
  cwd: string
  pid: number
  prompt?: string
  promptReady?: boolean
  cancelReceived?: boolean
  permissionPending?: boolean
  permissionRequest?: {
    sessionId: string
    toolCall: Record<string, unknown>
    options: Array<Record<string, unknown>>
  }
  permissionResponse?: {
    outcome:
      | { outcome: "selected"; optionId: string }
      | { outcome: "cancelled" }
  }
  setModeRequests?: Array<{ sessionId: string; modeId: string }>
  setConfigOptionRequests?: Array<{ sessionId: string; configId: string; value: string }>
  orphanPid?: number
}

export function fakeAcpAgentScript(
  capturePath: string,
  mode: "stream" | "cancel" | "prompt-error" | "permission" | "session-options" | "session-options-no-mode-update" | "session-options-config-rejected" | "connection-close",
  permissionOptionIds?: readonly string[]
) {
  const sdkUrl = import.meta.resolve("@agentclientprotocol/sdk")
  return `
import * as acp from ${JSON.stringify(sdkUrl)}
import { access, readFile, writeFile } from "node:fs/promises"
import { spawn } from "node:child_process"
import { Readable, Writable } from "node:stream"

const capturePath = ${JSON.stringify(capturePath)}
const mode = ${JSON.stringify(mode)}
const permissionOptionIds = ${JSON.stringify(permissionOptionIds ?? null)}
let sessionCwd = ""
let pendingPrompt = null
let orphanChild = null
let sessionConfigOptions = []
let stopping = false
const app = acp.agent({ name: "test-acp-session-agent" })
const save = async (update) => {
  let previous = {}
  try { previous = JSON.parse(await readFile(capturePath, "utf8")) } catch {}
  await writeFile(capturePath, JSON.stringify({ ...previous, ...update }))
}
const appendCapture = async (field, value) => {
  let previous = {}
  try { previous = JSON.parse(await readFile(capturePath, "utf8")) } catch {}
  const entries = Array.isArray(previous[field]) ? previous[field] : []
  await writeFile(capturePath, JSON.stringify({ ...previous, [field]: [...entries, value] }))
}
app.onRequest(acp.methods.agent.initialize, () => ({
  protocolVersion: acp.PROTOCOL_VERSION,
  agentCapabilities: { loadSession: false },
}))
app.onRequest(acp.methods.agent.session.new, async ({ params, client }) => {
  sessionCwd = params.cwd
  if (mode === "cancel") {
    orphanChild = spawn(process.execPath, ["--input-type=module", "-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    })
    orphanChild.once("close", () => { if (stopping) process.exit(0) })
  }
  const sessionId = "test-acp-session"
  await save({ cwd: sessionCwd, pid: process.pid, orphanPid: orphanChild?.pid })
  if (!mode.startsWith("session-options")) return { sessionId }

  const modes = {
    availableModes: [
      { id: "balanced", name: "Balanced" },
      { id: "fast", name: "Fast" },
    ],
    currentModeId: "balanced",
  }
  const configOptions = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "model-a",
      options: [
        { name: "Model A", value: "model-a" },
        { name: "Model B", value: "model-b" },
      ],
    },
    {
      id: "reasoning-effort",
      name: "Reasoning effort",
      category: "thought_level",
      type: "select",
      currentValue: "medium",
      options: [
        { name: "Low", value: "low" },
        { name: "Medium", value: "medium" },
        { name: "High", value: "high" },
      ],
    },
  ]
  const availableCommands = [{ name: "review", description: "Review the current changes" }]
  sessionConfigOptions = configOptions
  setImmediate(() => {
    void client.notify(acp.methods.client.session.update, {
      sessionId,
      update: { sessionUpdate: "available_commands_update", availableCommands },
    })
  })
  return { sessionId, modes, configOptions }
})
app.onRequest(acp.methods.agent.session.setMode, async ({ params, client }) => {
  await appendCapture("setModeRequests", params)
  if (mode !== "session-options-no-mode-update") {
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "current_mode_update", currentModeId: params.modeId },
    })
  }
  return {}
})
app.onRequest(acp.methods.agent.session.setConfigOption, async ({ params, client }) => {
  await appendCapture("setConfigOptionRequests", params)
  if (mode === "session-options-config-rejected" && params.configId === "model") {
    setTimeout(() => {
      const changedOptions = sessionConfigOptions.map((option) =>
        option.id === "reasoning-effort" ? { ...option, currentValue: "high" } : option
      )
      sessionConfigOptions = changedOptions
      void client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: "config_option_update", configOptions: changedOptions },
      })
    }, 50)
    throw new Error("FAKE_CONFIG_OPTION_REJECTION")
  }
  const updatedOptions = sessionConfigOptions.map((option) =>
    option.id === params.configId ? { ...option, currentValue: params.value } : option
  )
  sessionConfigOptions = updatedOptions
  await client.notify(acp.methods.client.session.update, {
    sessionId: params.sessionId,
    update: { sessionUpdate: "config_option_update", configOptions: updatedOptions },
  })
  return { configOptions: updatedOptions }
})
app.onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
  const prompt = params.prompt
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
  await save({ cwd: sessionCwd, pid: process.pid, prompt })
  process.stderr.write("FAKE_STDERR_DIAGNOSTIC\\n")
  const configuredSecret = process.env.BMAD_UI_TEST_SECRET
  if (configuredSecret) {
    const midpoint = Math.ceil(configuredSecret.length / 2)
    process.stderr.write(configuredSecret.slice(0, midpoint))
    const { promise, resolve } = Promise.withResolvers()
    setTimeout(resolve, 10)
    await promise
    process.stderr.write(configuredSecret.slice(midpoint) + "\\n")
  }
  if (mode === "prompt-error") {
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Partial before failure" },
      },
    })
    throw new Error("FAKE_PROMPT_REJECTION")
  }
  if (mode === "permission") {
    const toolCall = {
      toolCallId: "permission-tool-call",
      title: "Read a protected file",
      kind: "read",
      status: "pending",
      rawInput: { path: "secrets.txt" },
    }
    const options = permissionOptionIds === null
      ? [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
        ]
      : permissionOptionIds.map((optionId, index) => ({
          optionId,
          name: \`Permission option \${index + 1}\`,
          kind: ["allow_once", "reject_once", "allow_always", "reject_always"][index],
        }))
    await save({
      permissionPending: true,
      permissionRequest: { sessionId: params.sessionId, toolCall, options },
    })
    const permissionResponse = await client.request(acp.methods.client.session.requestPermission, {
      sessionId: params.sessionId,
      toolCall,
      options,
    })
    await save({ permissionPending: false, permissionResponse })
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: toolCall.toolCallId,
        status: permissionResponse.outcome.outcome === "selected" ? "completed" : "failed",
      },
    })
    return { stopReason: "end_turn" }
  }
  if (mode === "cancel") {
    const { promise, resolve } = Promise.withResolvers()
    pendingPrompt = {
      client,
      sessionId: params.sessionId,
      resolve: () => resolve({ stopReason: "cancelled" }),
    }
    await save({ promptReady: true })
    return await promise
  }
  for (const text of ["Reply: ", prompt]) {
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    })
  }
  return { stopReason: "end_turn" }
})
app.onNotification(acp.methods.agent.session.cancel, async ({ params }) => {
  if (!pendingPrompt || params.sessionId !== pendingPrompt.sessionId) return
  await save({ cancelReceived: true })
  await pendingPrompt.client.notify(acp.methods.client.session.update, {
    sessionId: pendingPrompt.sessionId,
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Drained output" },
    },
  })
  pendingPrompt.resolve()
  pendingPrompt = null
})
process.on("SIGTERM", () => {
  stopping = true
  if (!orphanChild || orphanChild.exitCode !== null) process.exit(0)
})
if (mode === "connection-close") {
  const closeSignalPath = \`\${capturePath}.close\`
  setInterval(() => {}, 1_000)
  void (async () => {
    while (true) {
      try {
        await access(closeSignalPath)
        break
      } catch {
        const { promise, resolve } = Promise.withResolvers()
        setTimeout(resolve, 10)
        await promise
      }
    }
    await save({ protocolClosed: true })
    process.stdout.end()
  })()
}

app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
`
}
