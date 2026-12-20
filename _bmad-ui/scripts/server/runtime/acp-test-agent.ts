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
  trailingPartialStderrWritten?: boolean
  lateStderrChildStarted?: boolean
  lateStderrChildPid?: number
  tailSent?: boolean
}


export function fakeAcpAgentScript(
  capturePath: string,
  mode: "stream" | "cancel" | "prompt-error" | "permission" | "session-options" | "session-options-no-mode-update" | "session-options-config-rejected" | "connection-close" | "connection-close-cancel" | "held-stdout-exit" | "trailing-partial" | "late-stderr" | "other-stream-text" | "partial-session-id" | "session-options-partial" | "session-new-rejected" | "unknown-root-control" | "cross-type-chunk" | "hostile-event-envelope" | "literal-redacted-marker" | "embedded-redacted-marker" | "stderr-redacted-marker" | "shutdown-tail" | "shutdown-last-error" | "cancel-race" | "held-prompt" | "queued-prompt-carry",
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
let promptCount = 0
let firstPromptHeld = false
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
  if (mode === "session-new-rejected") {
    const configuredSecret = process.env.BMAD_UI_TEST_SECRET
    const secretPrefix = configuredSecret
      ? configuredSecret.slice(0, Math.ceil(configuredSecret.length / 2))
      : "secret-prefix"
    throw new Error(secretPrefix)
  }
  const configuredSecret = process.env.BMAD_UI_TEST_SECRET
  if (mode === "held-stdout-exit") {
    const lateSuffix = configuredSecret?.slice(Math.ceil(configuredSecret.length / 2)) ?? ""
    const lateUpdate = {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: configuredSecret ?? "test-acp-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: lateSuffix },
        },
      },
    }
    const childScript =
      "import { writeFile } from 'node:fs/promises';\\n" +
      "const lateUpdate = " + JSON.stringify(lateUpdate) + ";\\n" +
      "const capturePath = " + JSON.stringify(capturePath) + ";\\n" +
      "setTimeout(() => {\\n" +
      "  process.stdout.write(JSON.stringify(lateUpdate) + '\\\\n', async () => {\\n" +
      "    await writeFile(capturePath + '.late', JSON.stringify({ lateStdoutWritten: true }));\\n" +
      "    process.exit(0);\\n" +
      "  });\\n" +
      "}, 2500);"
    orphanChild = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
      stdio: ["ignore", 1, "ignore"],
    })
  }
  if (mode === "cancel") {
    orphanChild = spawn(process.execPath, ["--input-type=module", "-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    })
    orphanChild.once("close", () => { if (stopping) process.exit(0) })
  }
  const sessionId = configuredSecret
    ? mode === "partial-session-id"
      ? configuredSecret.slice(0, Math.ceil(configuredSecret.length / 2))
      : configuredSecret
    : "test-acp-session"
  await save({ cwd: sessionCwd, pid: process.pid, orphanPid: orphanChild?.pid })
  if (!mode.startsWith("session-options")) return { sessionId }

  const partialModeId = configuredSecret
    ? \`mode-\${configuredSecret.slice(0, Math.ceil(configuredSecret.length / 2))}-id\`
    : "partial-secret-mode"
  const modes = {
    availableModes:
      mode === "session-options-partial"
        ? [
            { id: "balanced", name: "Balanced" },
            { id: partialModeId, name: "Partial secret mode" },
          ]
        : [
            { id: "balanced", name: "Balanced" },
            { id: "fast", name: "Fast" },
          ],
    currentModeId: mode === "session-options-partial" ? partialModeId : "balanced",
  }
  // configuredSecret already declared above
  const configOptions = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: configuredSecret ? configuredSecret + ":model-a" : "model-a",
      options: [
        { name: "Model A", value: "model-a" },
        { name: "Model B", value: "model-b" },
      ],
    },
    ...(configuredSecret ? [{
      id: configuredSecret ? \`cfg-\${configuredSecret.slice(0, Math.ceil(configuredSecret.length / 2))}-id\` : "secret-config",
      name: "Secret config option",
      category: "model",
      type: "select",
      currentValue: configuredSecret ? \`value-\${configuredSecret.slice(0, Math.ceil(configuredSecret.length / 2))}-a\` : "model-a",
      options: [
        { name: "Secret model", value: configuredSecret ? \`value-\${configuredSecret.slice(0, Math.ceil(configuredSecret.length / 2))}-b\` : "model-b" },
        { name: "Normal model", value: "model-a" },
      ],
    }] : []),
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
  const availableCommands = [{ name: "review", description: configuredSecret ? configuredSecret + ":review" : "Review the current changes" }]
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
  const configuredSecret = process.env.BMAD_UI_TEST_SECRET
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
    option.id === params.configId
      ? { ...option, currentValue: configuredSecret && option.id === "model" ? configuredSecret + ":" + params.value : params.value }
      : option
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
  promptCount += 1
  if (mode === "held-prompt" && !firstPromptHeld) {
    firstPromptHeld = true
    await save({ promptReady: true, prompt })
    while (true) {
      try {
        await readFile(\`\${capturePath}.release\`, "utf8")
        break
      } catch {}
      const { promise: delayPromise, resolve: finishDelay } = Promise.withResolvers()
      setTimeout(finishDelay, 25)
      await delayPromise
    }
    await save({ promptReleased: true })
    return { stopReason: "end_turn" }
  }
  if (mode === "queued-prompt-carry" && promptCount === 1) {
    const configuredSecret = process.env.BMAD_UI_TEST_SECRET ?? ""
    const midpoint = Math.ceil(configuredSecret.length / 2)
    const firstHalf = configuredSecret.slice(0, midpoint)
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: firstHalf },
      },
    })
    await save({ promptReady: true, prompt })
    while (true) {
      try {
        await readFile(\`\${capturePath}.release\`, "utf8")
        break
      } catch {}
      const { promise: delayPromise, resolve: finishDelay } = Promise.withResolvers()
      setTimeout(finishDelay, 25)
      await delayPromise
    }
    const secondHalf = configuredSecret.slice(midpoint)
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: secondHalf },
      },
    })
    await save({ promptReleased: true })
    return { stopReason: "end_turn" }
  }
  if (mode === "held-stdout-exit") {
    const configuredSecret = process.env.BMAD_UI_TEST_SECRET ?? ""
    if (configuredSecret) {
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: configuredSecret.slice(0, Math.ceil(configuredSecret.length / 2)),
          },
        },
      })
    }
    process.exit(0)
  }
  if (mode === "stderr-redacted-marker") {
    const configuredSecret = process.env.BMAD_UI_TEST_SECRET
    const midpoint = Math.ceil(configuredSecret.length / 2)
    const { promise: diagnosticWritten, resolve: resolveDiagnostic } = Promise.withResolvers()
    process.stderr.write("FAKE_STDERR_DIAGNOSTIC\\n", resolveDiagnostic)
    await diagnosticWritten
    const { promise: markerWritten, resolve: resolveMarker } = Promise.withResolvers()
    process.stderr.write(configuredSecret.slice(0, midpoint) + "[REDACTED]", resolveMarker)
    await markerWritten
    const { promise: tailWritten, resolve: resolveTail } = Promise.withResolvers()
    process.stderr.write(configuredSecret.slice(midpoint) + "\\n", resolveTail)
    await tailWritten
    return { stopReason: "end_turn" }
  }
  if (mode === "other-stream-text") {
    const configuredSecret = process.env.BMAD_UI_TEST_SECRET
    if (configuredSecret) {
      const midpoint = Math.ceil(configuredSecret.length / 2)
      const firstHalf = configuredSecret.slice(0, midpoint)
      const toolCallId = "__proto__"
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          rawInput: { query: firstHalf, ["prefix-" + firstHalf + "-key"]: "safe" },
          content: [{ type: "content", content: { content: { type: "text", text: "prefix-" + firstHalf } } }],
          rawOutput: "prefix-" + firstHalf,
        },
      })
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "thinking" },
        },
      })
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          rawInput: { query: "safe-prefix-" + configuredSecret + "-safe-suffix" },
          content: [{ type: "content", content: { content: { type: "text", text: "safe-prefix-" + configuredSecret + "-safe-suffix" } } }],
          rawOutput: "safe-prefix-" + configuredSecret + "-safe-suffix",
        },
      })
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: configuredSecret.slice(0, midpoint) },
        },
      })
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "thinking" },
        },
      })
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: configuredSecret.slice(midpoint) },
        },
      })
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "prefix-" + firstHalf },
        },
      })
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "safe-prefix-" + firstHalf + "-safe-suffix" },
        },
      })
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "prefix-" + firstHalf, priority: "high", status: "pending" }],
        },
      })
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "plan_update",
          plan: { type: "items", planId: "test-plan", entries: [{ content: "safe-prefix-" + firstHalf + "-safe-suffix", priority: "high", status: "in_progress" }] },
        },
      })
    }
    return { stopReason: "end_turn" }
  }
  if (mode === "trailing-partial") {
    const configuredSecret = process.env.BMAD_UI_TEST_SECRET
    if (configuredSecret) {
      const { promise, resolve } = Promise.withResolvers()
      process.stderr.write(configuredSecret.slice(0, Math.ceil(configuredSecret.length / 2)), resolve)
      await promise
    }
    await save({ trailingPartialStderrWritten: true })
    return { stopReason: "end_turn" }
  }
  if (mode === "late-stderr") {
    const configuredSecret = process.env.BMAD_UI_TEST_SECRET
    if (configuredSecret) {
      const midpoint = Math.ceil(configuredSecret.length / 2)
      const firstHalf = configuredSecret.slice(0, midpoint)
      const secondHalf = configuredSecret.slice(midpoint)
      const { promise, resolve } = Promise.withResolvers()
      process.stderr.write(firstHalf, resolve)
      await promise
      const childScript =
        "const parentPid = " + JSON.stringify(process.pid) + ";\\n" +
        "const suffix = " + JSON.stringify(secondHalf) + ";\\n" +
        "const timer = setInterval(() => {\\n" +
        "  try { process.kill(parentPid, 0) }\\n" +
        "  catch (error) { clearInterval(timer); process.stderr.write(suffix); process.exit(0) }\\n" +
        "}, 25);\\n"
      const lateChild = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
        stdio: ["ignore", "ignore", "inherit"],
        detached: true,
      })
      lateChild.unref()
      await save({ lateStderrChildStarted: true, lateStderrChildPid: lateChild.pid })
    } else {
      await save({ lateStderrChildStarted: true })
    }
    return { stopReason: "end_turn" }
  }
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
      title: configuredSecret ? configuredSecret : "Read a protected file",
      kind: "read",
      status: "pending",
      rawInput: configuredSecret
        ? (() => {
            const midpoint = Math.ceil(configuredSecret.length / 2)
            const firstHalf = configuredSecret.slice(0, midpoint)
            const rawInput = {}
            rawInput[configuredSecret] = configuredSecret
            rawInput["prefix-" + firstHalf] = "harmless"
            return rawInput
          })()
        : { path: "secrets.txt" },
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
  if (mode === "shutdown-last-error") {
    const { promise, resolve } = Promise.withResolvers()
    pendingPrompt = {
      client,
      sessionId: params.sessionId,
      resolve: () => resolve({ stopReason: "cancelled" }),
    }
    await save({ promptReady: true })
    return await promise
  }
  if (mode === "shutdown-tail") {
    const configuredSecret = process.env.BMAD_UI_TEST_SECRET ?? ""
    const midpoint = Math.ceil(configuredSecret.length / 2)
    const firstHalf = configuredSecret.slice(0, midpoint)
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: firstHalf },
      },
    })
    const { promise, resolve } = Promise.withResolvers()
    pendingPrompt = {
      client,
      sessionId: params.sessionId,
      resolve: () => resolve({ stopReason: "cancelled" }),
      tail: configuredSecret.slice(midpoint),
    }
    await save({ promptReady: true })
    return await promise
  }
  if (mode === "cancel-race" && promptCount === 1) {
    const { promise, resolve } = Promise.withResolvers()
    pendingPrompt = {
      client,
      sessionId: params.sessionId,
      resolve: () => resolve({ stopReason: "cancelled" }),
    }
    await save({ promptReady: true })
    return await promise
  }
  if (mode === "cancel-race") {
    await save({ promptReady: true })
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
  if (mode === "connection-close-cancel") {
    const { promise, resolve } = Promise.withResolvers()
    pendingPrompt = {
      client,
      sessionId: params.sessionId,
      resolve: () => resolve({ stopReason: "cancelled" }),
    }
    await save({ promptReady: true })
    return await promise
  }
  if (mode === "unknown-root-control" && configuredSecret) {
    const midpoint = Math.ceil(configuredSecret.length / 2)
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "unknown-" + configuredSecret.slice(0, midpoint) },
    })
  }
  if (mode === "hostile-event-envelope") {
    const update = JSON.parse(
      '{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"hostile envelope payload"},"type":"session_status","seq":999999,"__proto__":"constructor"}',
    )
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update,
    })
    return { stopReason: "end_turn" }
  }
  if (mode === "embedded-redacted-marker" && configuredSecret) {
    const firstHalf = configuredSecret.slice(0, Math.ceil(configuredSecret.length / 2))
    const text = firstHalf + "[REDACTED] safe " + firstHalf + " trailing"
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    })
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "plan",
        entries: [{ content: text, priority: "high", status: "pending" }],
      },
    })
    return { stopReason: "end_turn" }
  }
  if (mode === "literal-redacted-marker" && configuredSecret) {
    const midpoint = Math.ceil(configuredSecret.length / 2)
    const firstHalf = configuredSecret.slice(0, midpoint)
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: \`\${firstHalf}[REDACTED]\` },
      },
    })
    const secondHalf = configuredSecret.slice(midpoint)
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: secondHalf },
      },
    })
    return { stopReason: "end_turn" }
  }
  if (mode === "cross-type-chunk" && configuredSecret) {
    const midpoint = Math.ceil(configuredSecret.length / 2)
    const firstHalf = configuredSecret.slice(0, midpoint)
    const secondHalf = configuredSecret.slice(midpoint)
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: \`safe-\${firstHalf}\` } },
    })
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: \`\${secondHalf}-harmless\` } },
    })
    return { stopReason: "end_turn" }
  }
  const promptChunks = ["Reply: ", prompt]
  if (configuredSecret) {
    const midpoint = Math.ceil(configuredSecret.length / 2)
    promptChunks.push(configuredSecret.slice(0, midpoint))
  }
  for (const text of promptChunks) {
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    })
  }
  if (configuredSecret) {
    const midpoint = Math.ceil(configuredSecret.length / 2)
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } },
    })
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: configuredSecret.slice(midpoint) } },
    })
  }
  return { stopReason: "end_turn" }
})
app.onNotification(acp.methods.agent.session.cancel, async ({ params }) => {
  if (!pendingPrompt || params.sessionId !== pendingPrompt.sessionId) return
  await save({ cancelReceived: true })
  if (mode === "shutdown-last-error") {
    const configuredSecret = process.env.BMAD_UI_TEST_SECRET ?? ""
    const midpoint = Math.ceil(configuredSecret.length / 2)
    const writes = [
      "FAKE_STDERR_DIAGNOSTIC\\n",
      configuredSecret.slice(0, midpoint) + "[REDACTED]",
      configuredSecret.slice(midpoint) + "\\n",
    ]
    for (const chunk of writes) {
      const { promise, resolve } = Promise.withResolvers()
      process.stderr.write(chunk, resolve)
      await promise
    }
    const { promise: processingDelay, resolve: finishProcessingDelay } = Promise.withResolvers()
    setTimeout(finishProcessingDelay, 100)
    await processingDelay
    process.exit(1)
  }
  if (mode === "connection-close-cancel") {
    return
  }
  const pendingTail = pendingPrompt.tail
  if (pendingTail) {
    await pendingPrompt.client.notify(acp.methods.client.session.update, {
      sessionId: pendingPrompt.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: pendingTail },
      },
    })
    await save({ tailSent: true })
  } else {
    await pendingPrompt.client.notify(acp.methods.client.session.update, {
      sessionId: pendingPrompt.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Drained output" },
      },
    })
  }
  pendingPrompt.resolve()
  pendingPrompt = null
})
process.on("SIGTERM", () => {
  stopping = true
  if (!orphanChild || orphanChild.exitCode !== null) process.exit(0)
})
if (mode === "connection-close" || mode === "connection-close-cancel") {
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

export function fakeAcpCancelAgentScript(capturePath: string) {
  const sdkUrl = import.meta.resolve("@agentclientprotocol/sdk")
  return `
import * as acp from ${JSON.stringify(sdkUrl)}
import { readFile, writeFile } from "node:fs/promises"
import { spawn } from "node:child_process"
import { Readable, Writable } from "node:stream"

const capturePath = ${JSON.stringify(capturePath)}
let sessionCwd = ""
let pendingPrompt = null
let orphanChild = null
let stopping = false
const app = acp.agent({ name: "test-acp-session-agent" })
const save = async (update) => {
  let previous = {}
  try { previous = JSON.parse(await readFile(capturePath, "utf8")) } catch {}
  await writeFile(capturePath, JSON.stringify({ ...previous, ...update }))
}
app.onRequest(acp.methods.agent.initialize, () => ({
  protocolVersion: acp.PROTOCOL_VERSION,
  agentCapabilities: { loadSession: false },
}))
app.onRequest(acp.methods.agent.session.new, async ({ params }) => {
  sessionCwd = params.cwd
  orphanChild = spawn(process.execPath, ["--input-type=module", "-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  })
  orphanChild.once("close", () => { if (stopping) process.exit(0) })
  const configuredSecret = process.env.BMAD_UI_TEST_SECRET
  const sessionId = configuredSecret ? configuredSecret : "test-acp-session"
  await save({ cwd: sessionCwd, pid: process.pid, orphanPid: orphanChild?.pid })
  return { sessionId }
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
  const { promise: promptPromise, resolve: resolvePrompt } = Promise.withResolvers()
  pendingPrompt = {
    client,
    sessionId: params.sessionId,
    resolve: () => resolvePrompt({ stopReason: "cancelled" }),
  }
  await save({ promptReady: true })
  return await promptPromise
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
app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
`
}
