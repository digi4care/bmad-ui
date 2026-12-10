import { expect, test, type Page, type Route } from "@playwright/test"
import overviewFixture from "./fixtures/overview-known-counts.json" with { type: "json" }

type Harness = { id: string; label: string; enabled: boolean }
type ProjectRecord = { id: string; path: string; name: string; lastOpenedAt: string }
type ProjectState = { activeProject: ProjectRecord; recentProjects: ProjectRecord[] }
type AcpSession = {
  id: string
  harnessId: string
  harnessLabel: string
  projectRoot: string
  status: "starting" | "active" | "stopping" | "closed" | "failed"
  createdAt: string
  endedAt: string | null
  agentSessionId: string | null
  lastError: string | null
  stderrLogPath: string
  modes?: {
    availableModes: Array<{ id: string; name: string }>
    currentModeId: string
  }
  configOptions?: Array<{
    id: string
    name: string
    category: string
    type: "select"
    currentValue: string
    options: Array<{ value: string; name: string }>
  }>
}
type AcpEvent = { seq: number; type: string; [key: string]: unknown }
type MockEventSource = {
  emit(event: AcpEvent): void
  disconnect(): void
  reconnect(): void
}
type TestWindow = Window & { __acpMock?: { sources: MockEventSource[] } }

type ApiOptions = {
  harnesses?: Harness[]
  shouldFailHarnessRequest?: () => boolean
  harnessesGate?: Promise<void>
  getProjects?: () => ProjectState
  onProjectActivate?: (route: Route) => Promise<void>
  sessions?: () => Array<{ id: string; harnessLabel: string; projectRoot: string; status: string }>
  snapshot?: AcpSession | null
  onStart?: (route: Route) => Promise<void>
  onPrompt?: (route: Route) => Promise<void>
  onCancel?: (route: Route) => Promise<void>
  onWorkflow?: (route: Route) => Promise<void>
  onPermission?: (route: Route) => Promise<void>
  onMode?: (route: Route) => Promise<void>
  onConfigOption?: (route: Route) => Promise<void>
}

const OWNER_PROJECT: ProjectRecord = {
  id: "/workspace/owner-project",
  path: "/workspace/owner-project",
  name: "Owner Project",
  lastOpenedAt: "2026-12-07T10:00:00.000Z",
}
const SELECTED_PROJECT: ProjectRecord = {
  id: "/workspace/selected-project",
  path: "/workspace/selected-project",
  name: "Selected Project",
  lastOpenedAt: "2026-12-07T11:00:00.000Z",
}
const DEFAULT_PROJECTS = {
  activeProject: SELECTED_PROJECT,
  recentProjects: [SELECTED_PROJECT, OWNER_PROJECT],
}
const HARNESS_A: Harness = {
  id: "9f2ac33d-5e1b-4b24-8e99-52ae06a5d170",
  label: "Test ACP",
  enabled: true,
}
const HARNESS_B: Harness = {
  id: "61d8e86f-5079-4bab-9025-45da1e7a5a68",
  label: "Second ACP",
  enabled: true,
}
const DISABLED_HARNESS: Harness = {
  id: "7d3269ef-34ce-4bc7-b5ea-df3ea860a33f",
  label: "Disabled ACP",
  enabled: false,
}
const SESSION_ID = "acp-session-ui-123"
const SESSION_SNAPSHOT: AcpSession = {
  id: SESSION_ID,
  harnessId: HARNESS_A.id,
  harnessLabel: HARNESS_A.label,
  projectRoot: OWNER_PROJECT.path,
  status: "active",
  createdAt: "2026-12-07T10:00:00.000Z",
  endedAt: null,
  agentSessionId: "fake-agent-session",
  lastError: null,
  stderrLogPath: "/private/test/stderr.log",
}

async function installEventSourceMock(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const sources: MockEventSource[] = []
    class MockSource implements MockEventSource {
      onopen: ((event: Event) => void) | null = null
      onmessage: ((event: MessageEvent) => void) | null = null
      onerror: ((event: Event) => void) | null = null

      constructor(_url: string) {
        sources.push(this)
        queueMicrotask(() => this.onopen?.(new Event("open")))
      }

      emit(event: AcpEvent) {
        this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) }))
      }

      disconnect() {
        this.onerror?.(new Event("error"))
      }

      reconnect() {
        this.onopen?.(new Event("open"))
      }

      close() {}
    }
    Object.defineProperty(window, "EventSource", { configurable: true, value: MockSource })
    Object.defineProperty(window, "__acpMock", { configurable: true, value: { sources } })
  })
}

async function mockGlobalApis(page: Page, options: ApiOptions = {}): Promise<void> {
  let harnessRequests = 0
  await page.route("**/api/**", async (route) => {
    await route.fulfill({ status: 404, json: { error: "Unmocked test API request" } })
  })
  await page.route("**/api/browser-session", async (route) => {
    await route.fulfill({
      status: 200,
      headers: { "Set-Cookie": "bmad_ui_session=test-session; Path=/; SameSite=Strict" },
      json: { csrfToken: "test-csrf-token" },
    })
  })
  await page.route("**/api/projects", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ json: options.getProjects?.() ?? options.projects ?? DEFAULT_PROJECTS })
      return
    }
    await route.fulfill({ json: options.getProjects?.() ?? options.projects ?? DEFAULT_PROJECTS })
  })
  await page.route("**/api/projects/activate", async (route) => {
    if (options.onProjectActivate) return options.onProjectActivate(route)
    await route.fulfill({ json: options.getProjects?.() ?? options.projects ?? DEFAULT_PROJECTS })
  })
  await page.route("**/api/analytics", async (route) => {
    await route.fulfill({ json: { sessions: [] } })
  })
  await page.route("**/api/overview", async (route) => {
    await route.fulfill({ json: overviewFixture })
  })
  await page.route("**/api/harnesses", async (route) => {
    if (options.shouldFailHarnessRequest?.()) {
      await route.fulfill({ status: 503, json: { error: "Harness settings unavailable" } })
      return
    }
    if (options.harnessesGate) await options.harnessesGate
    await route.fulfill({ json: { harnesses: options.harnesses ?? [HARNESS_A] } })
  })
  await page.route("**/api/workflow/run-skill", async (route) => {
    if (options.onWorkflow) return options.onWorkflow(route)
    await route.fulfill({ status: 201, json: { sessionId: "workflow-session-ui-1" } })
  })
  await page.route("**/api/acp/sessions/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname
    if (route.request().method() === "GET") {
      if (pathname.endsWith("/events")) {
        await route.fulfill({ status: 200, contentType: "text/event-stream", body: "" })
        return
      }
      if (options.snapshot) {
        await route.fulfill({ json: { session: options.snapshot } })
        return
      }
      await route.fulfill({ status: 404, json: { error: "ACP session not found" } })
      return
    }
    if (pathname.endsWith("/mode")) {
      if (options.onMode) return options.onMode(route)
      await route.fulfill({ status: 202, json: { accepted: true } })
      return
    }
    if (pathname.endsWith("/config-option")) {
      if (options.onConfigOption) return options.onConfigOption(route)
      await route.fulfill({ status: 202, json: { accepted: true } })
      return
    }
    if (pathname.endsWith("/prompt")) {
      if (options.onPrompt) return options.onPrompt(route)
      await route.fulfill({ status: 202, json: { accepted: true } })
      return
    }
    if (pathname.endsWith("/cancel")) {
      if (options.onCancel) return options.onCancel(route)
      await route.fulfill({ status: 202, json: { accepted: true } })
      return
    }
    if (pathname.includes("/permission")) {
      if (options.onPermission) return options.onPermission(route)
      await route.fulfill({ status: 202, json: { accepted: true } })
      return
    }
    await route.fulfill({ status: 404, json: { error: "Unknown ACP endpoint" } })
  })
  await page.route("**/api/acp/sessions", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ json: { sessions: options.sessions?.() ?? [] } })
      return
    }
    if (options.onStart) return options.onStart(route)
    await route.fulfill({ status: 201, json: { sessionId: SESSION_ID } })
  })
}

async function openNewChat(page: Page) {
  await page.getByRole("button", { name: "+ New Chat" }).click()
  return page.getByRole("dialog", { name: "New Chat" })
}

async function emitEvents(page: Page, events: AcpEvent[]): Promise<void> {
  await page.waitForFunction(() => Boolean((window as TestWindow).__acpMock?.sources.length))
  await page.evaluate((values) => {
    const sources = (window as TestWindow).__acpMock?.sources ?? []
    for (const event of values) sources[sources.length - 1]?.emit(event)
  }, events)
}

async function changeTransport(page: Page, action: "disconnect" | "reconnect"): Promise<void> {
  await page.evaluate((selectedAction) => {
    const sources = (window as TestWindow).__acpMock?.sources ?? []
    const source = sources[sources.length - 1]
    if (selectedAction === "disconnect") source?.disconnect()
    else source?.reconnect()
  }, action)
}

function sessionEvents(): AcpEvent[] {
  return [
    { seq: 0, type: "session_status", status: "active" },
    { seq: 1, type: "prompt_sent", message: "What changed?" },
    { seq: 2, type: "agent_message_chunk", content: { type: "text", text: "First part " } },
    { seq: 3, type: "agent_message_chunk", content: { type: "text", text: "second part" } },
    { seq: 4, type: "raw_acp_frame", text: "RAW_ACP_FRAME_MARKER" },
  ]
}

test("New Chat loads only enabled ACP harnesses and starts in the selected project @global-app", async ({ page }) => {
  await installEventSourceMock(page)
  const harnessesGate = Promise.withResolvers<void>()
  const startGate = Promise.withResolvers<void>()
  let startRequests = 0
  let startBody: unknown
  let startedSessions: Array<{ id: string; harnessLabel: string; projectRoot: string; status: string }> = []
  await mockGlobalApis(page, {
    harnesses: [HARNESS_A, DISABLED_HARNESS, HARNESS_B],
    harnessesGate: harnessesGate.promise,
    sessions: () => startedSessions,
    snapshot: { ...SESSION_SNAPSHOT, id: SESSION_ID },
    onStart: async (route) => {
      startRequests += 1
      startBody = route.request().postDataJSON()
      await startGate.promise
      startedSessions = [
        {
          id: SESSION_ID,
          harnessLabel: HARNESS_B.label,
          projectRoot: SELECTED_PROJECT.path,
          status: "active",
        },
      ]
      await route.fulfill({ status: 201, json: { sessionId: SESSION_ID } })
    },
  })
  await page.goto("/")
  const dialog = await openNewChat(page)
  await expect(dialog.getByText("Loading harnesses…")).toBeVisible()
  await expect(dialog.getByLabel("Skill")).toBeEnabled()
  await expect(dialog.getByRole("button", { name: "Run" })).toBeEnabled()
  await expect(dialog.getByRole("button", { name: "Start session" })).toHaveCount(0)

  harnessesGate.resolve()
  const harnessSelect = dialog.getByLabel("Harness")
  await expect(harnessSelect).toHaveValue(HARNESS_A.id)
  await expect(harnessSelect.locator("option")).toHaveCount(2)
  await expect(harnessSelect).not.toContainText("Disabled ACP")
  await harnessSelect.selectOption(HARNESS_B.id)
  await expect(dialog.getByText("Project: Selected Project")).toBeVisible()
  await expect(dialog.locator(".new-chat-acp").getByLabel("Prompt")).toHaveCount(0)
  await expect(dialog.getByText("BMAD workflow")).toBeVisible()
  await expect(page.locator(".sidebar-nav").getByText("ACP session")).toHaveCount(0)

  const startButton = dialog.getByRole("button", { name: "Start session" })
  await startButton.evaluate((element) => {
    const button = element as HTMLButtonElement
    button.click()
    button.click()
  })
  const startingButton = dialog.getByRole("button", { name: "Starting…" })
  await expect(startingButton).toBeDisabled()
  await expect.poll(() => startRequests).toBe(1)
  startGate.resolve()

  await expect(page).toHaveURL(new RegExp(`/session/${SESSION_ID}$`))
  const composer = page.getByPlaceholder(/Send a prompt/)
  await expect(composer).toBeFocused()
  const sessionLink = page.locator(".sidebar-submenu").getByRole("link", { name: HARNESS_B.label })
  await expect(sessionLink).toBeVisible()
  await expect(sessionLink).toHaveAttribute("title", SELECTED_PROJECT.path)
  await expect(page.locator(".sidebar-nav").getByText("ACP session")).toHaveCount(0)
  expect(startBody).toEqual({ harnessId: HARNESS_B.id })
})

test("New Chat starts an ACP session in local mode without a selected project", async ({ page }) => {
  await installEventSourceMock(page)
  let startBody: unknown
  await mockGlobalApis(page, {
    snapshot: SESSION_SNAPSHOT,
    onStart: async (route) => {
      startBody = route.request().postDataJSON()
      await route.fulfill({ status: 201, json: { sessionId: SESSION_ID } })
    },
  })
  await page.goto("/")
  const dialog = await openNewChat(page)
  await expect(dialog.locator(".new-chat-acp-project")).toHaveText("Current workspace")
  await expect(dialog.getByLabel("Harness")).toHaveValue(HARNESS_A.id)

  const startButton = dialog.getByRole("button", { name: "Start session" })
  await expect(startButton).toBeEnabled()
  await startButton.click()

  await expect(page).toHaveURL(new RegExp(`/session/${SESSION_ID}$`))
  await expect(page.getByText(HARNESS_A.label, { exact: true })).toBeVisible()
  expect(startBody).toEqual({ harnessId: HARNESS_A.id })
})

test("Harness request failures retry into the no-enabled-harness state @global-app", async ({ page }) => {
  let shouldFailHarnessRequest = true
  await mockGlobalApis(page, {
    shouldFailHarnessRequest: () => shouldFailHarnessRequest,
    harnesses: [],
  })
  await page.goto("/")
  const dialog = await openNewChat(page)
  await expect(dialog.getByRole("alert")).toContainText("Harness settings unavailable", {
    timeout: 15_000,
  })
  shouldFailHarnessRequest = false
  await dialog.getByRole("button", { name: "Retry" }).click()
  await expect(dialog.getByText(/No enabled harnesses/)).toBeVisible()
  await expect(dialog.getByRole("link", { name: "Configure ACP harnesses" })).toHaveAttribute(
    "href",
    "/settings"
  )
  await expect(dialog.getByRole("button", { name: "Start session" })).toHaveCount(0)
  await expect(dialog.getByLabel("Skill")).toBeEnabled()
  await expect(dialog.getByRole("button", { name: "Run" })).toBeEnabled()
})
test("Start failures retain the selected harness and show an inline actionable error @global-app", async ({ page }) => {
  await installEventSourceMock(page)
  let starts = 0
  await mockGlobalApis(page, {
    harnesses: [HARNESS_A, HARNESS_B],
    snapshot: SESSION_SNAPSHOT,
    onStart: async (route) => {
      starts += 1
      if (starts === 1) {
        await route.fulfill({ status: 502, json: { error: "ACP agent could not start safely" } })
      } else {
        await route.fulfill({ status: 201, json: { sessionId: SESSION_ID } })
      }
    },
  })
  await page.goto("/")
  const dialog = await openNewChat(page)
  await expect(dialog.getByLabel("Harness")).toHaveValue(HARNESS_A.id)
  await dialog.getByLabel("Harness").selectOption(HARNESS_B.id)
  await dialog.getByRole("button", { name: "Start session" }).click()
  await expect(dialog.getByRole("alert")).toHaveText("ACP agent could not start safely")
  await expect(dialog.getByLabel("Harness")).toHaveValue(HARNESS_B.id)
  await expect(page).toHaveURL(/\/$/)
  await dialog.getByRole("button", { name: "Start session" }).click()
  await expect(page).toHaveURL(new RegExp(`/session/${SESSION_ID}$`))
})

test("The existing BMAD workflow form still submits its original payload", async ({ page }) => {
  let workflowPayload: unknown
  await mockGlobalApis(page, {
    harnesses: [],
    onWorkflow: async (route) => {
      workflowPayload = route.request().postDataJSON()
      await route.fulfill({ status: 201, json: { sessionId: "workflow-session-ui-1" } })
    },
  })
  await page.goto("/")
  const dialog = await openNewChat(page)
  await expect(dialog.getByText("BMAD workflow")).toBeVisible()
  await dialog.getByLabel("Prompt").fill("Keep the legacy flow intact")
  await dialog.getByRole("button", { name: "Run" }).click()
  await expect(page).toHaveURL(/\/session\/workflow-session-ui-1$/)
  expect(workflowPayload).toEqual({
    skill: "bmad-quick-dev",
    model: "claude-sonnet-4.6",
    prompt: "Keep the legacy flow intact",
  })
})

test("ACP chat appends typed chunks and ignores unrecognized protocol frames", async ({ page }) => {
  await installEventSourceMock(page)
  await mockGlobalApis(page, { snapshot: SESSION_SNAPSHOT })
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto(`/session/${SESSION_ID}`)
  await emitEvents(page, sessionEvents())
  await expect(page.locator(".acp-bubble-user")).toHaveText("What changed?")
  await expect(page.locator(".acp-bubble-assistant")).toHaveCount(1)
  await expect(page.locator(".acp-bubble-assistant")).toHaveText("First part second part")
  await expect(page.getByText("RAW_ACP_FRAME_MARKER")).toHaveCount(0)
  await expect(page.getByLabel("Assistant is responding")).toBeVisible()
  await expect(page.getByRole("button", { name: "Cancel prompt" })).toBeVisible()
  await expect(page.locator(".chat-layout")).toHaveJSProperty(
    "scrollWidth",
    await page.locator(".chat-layout").evaluate((element) => element.clientWidth)
  )
})

test("ACP prompt submission retains the draft until accepted and supports Shift+Enter", async ({ page }) => {
  const promptGate = Promise.withResolvers<void>()
  let receivedMessage: unknown
  await installEventSourceMock(page)
  await mockGlobalApis(page, {
    snapshot: SESSION_SNAPSHOT,
    onPrompt: async (route) => {
      receivedMessage = route.request().postDataJSON()
      await promptGate.promise
      await route.fulfill({ status: 202, json: { accepted: true } })
    },
  })
  await page.goto(`/session/${SESSION_ID}`)
  await emitEvents(page, [
    { seq: 0, type: "session_status", status: "active" },
    { seq: 1, type: "prompt_completed" },
  ])
  const composer = page.getByPlaceholder(/Send a prompt/)
  await composer.fill("First line")
  await composer.press("Shift+Enter")
  await composer.type("second line")
  await expect(composer).toHaveValue("First line\nsecond line")
  await composer.press("Enter")
  await expect.poll(() => receivedMessage).toEqual({ message: "First line\nsecond line" })
  await expect(composer).toBeDisabled()
  await expect(composer).toHaveValue("First line\nsecond line")
  promptGate.resolve()
  await expect(composer).toBeEnabled()
  await expect(composer).toHaveValue("")
})

test("Transport loss preserves the conversation, warns, and prevents sending until resynchronized", async ({ page }) => {
  await installEventSourceMock(page)
  await mockGlobalApis(page, { snapshot: SESSION_SNAPSHOT })
  await page.goto(`/session/${SESSION_ID}`)
  await emitEvents(page, sessionEvents())
  await expect(page.locator(".acp-bubble-assistant")).toHaveText("First part second part")
  await changeTransport(page, "disconnect")
  await expect(page.getByRole("status").filter({ hasText: "Reconnecting" })).toBeVisible()
  await expect(page.locator(".acp-bubble-assistant")).toHaveText("First part second part")
  await expect(page.getByRole("button", { name: "Cancel prompt" })).toBeVisible()
  await expect(page.getByPlaceholder(/Send a prompt/)).toBeDisabled()
  await changeTransport(page, "reconnect")
  await expect(page.getByRole("status").filter({ hasText: "Reconnecting" })).toHaveCount(0)
})

test("ACP session header identifies its harness and owning project without legacy controls", async ({ page }) => {
  await installEventSourceMock(page)
  await mockGlobalApis(page, { snapshot: SESSION_SNAPSHOT })
  await page.goto(`/session/${SESSION_ID}`)
  await expect(page.getByText(HARNESS_A.label, { exact: true })).toBeVisible()
  await expect(page.locator(".chat-topbar-story")).toHaveAttribute("title", OWNER_PROJECT.path)
  await expect(page.getByRole("button", { name: /Start|Abort/i })).toHaveCount(0)
  await expect(page.getByRole("button", { name: /Stop service/i })).toHaveCount(0)
})

test("ACP session details disclose the session ID and owning project path", async ({ page }) => {
  await installEventSourceMock(page)
  await mockGlobalApis(page, { snapshot: SESSION_SNAPSHOT })
  await page.goto(`/session/${SESSION_ID}`)
  await expect(page.getByText(SESSION_ID, { exact: true })).toBeVisible()
  await expect(page.locator(".chat-topbar-story")).toHaveAttribute("title", OWNER_PROJECT.path)
})
test("ACP chat shows the session creation time in its header", async ({ page }) => {
  await installEventSourceMock(page)
  await mockGlobalApis(page, { snapshot: SESSION_SNAPSHOT })
  await page.goto(`/session/${SESSION_ID}`)
  const expectedDate = await page.evaluate(
    (value) => new Date(value).toLocaleString(),
    SESSION_SNAPSHOT.createdAt
  )
  await expect(page.locator(".chat-topbar-meta")).toHaveText(expectedDate)
})


test("ACP session view identifies the owning project by name @global-app", async ({ page }) => {
  await installEventSourceMock(page)
  await mockGlobalApis(page, { snapshot: SESSION_SNAPSHOT })
  await page.goto(`/session/${SESSION_ID}`)
  const ownerHeader = page.locator(".chat-topbar-story")
  await expect(ownerHeader).toHaveText(OWNER_PROJECT.name)
  await expect(ownerHeader).toHaveAttribute("title", OWNER_PROJECT.path)
})

test("ACP view explains that prompts remain bound to the owning project @global-app", async ({ page }) => {
  await installEventSourceMock(page)
  await mockGlobalApis(page, { snapshot: SESSION_SNAPSHOT })
  await page.goto(`/session/${SESSION_ID}`)
  await expect(page.getByText(/Prompts still run in the owning project/i)).toBeVisible()
})

test("Project switching keeps the ACP session link and reopens the original owner @global-app", async ({ page }) => {
  await installEventSourceMock(page)
  let projects = DEFAULT_PROJECTS
  const sessions = [
    {
      id: SESSION_ID,
      harnessLabel: HARNESS_A.label,
      projectRoot: OWNER_PROJECT.path,
      status: "active",
    },
  ]
  await mockGlobalApis(page, {
    getProjects: () => projects,
    sessions: () => sessions,
    snapshot: SESSION_SNAPSHOT,
    onProjectActivate: async (route) => {
      const { id } = route.request().postDataJSON() as { id: string }
      const activeProject = projects.recentProjects.find((project) => project.id === id)
      if (!activeProject) {
        await route.fulfill({ status: 404, json: { error: "Project not found" } })
        return
      }
      projects = { ...projects, activeProject }
      await route.fulfill({ json: projects })
    },
  })
  await page.goto(`/session/${SESSION_ID}`)
  await emitEvents(page, sessionEvents())
  await page.getByRole("button", { name: "Choose another project" }).click()
  await expect(page.getByRole("heading", { name: "Choose a project" })).toBeVisible()
  await page.getByRole("button", { name: /Owner Project/ }).click()
  await expect(page.locator(".sidebar-project-name")).toHaveText(OWNER_PROJECT.name)
  const sessionLink = page.locator(".sidebar-submenu").getByRole("link", { name: HARNESS_A.label })
  await expect(sessionLink).toBeVisible()
  await sessionLink.click()
  await expect(page).toHaveURL(new RegExp(`/session/${SESSION_ID}$`))
  await expect(page.locator(".chat-topbar-story")).toHaveAttribute("title", OWNER_PROJECT.path)
  await emitEvents(page, sessionEvents())
  await expect(page.locator(".acp-bubble-assistant")).toHaveText("First part second part")
})

test("A rejected prompt preserves the draft and exposes the error as an accessible alert", async ({ page }) => {
  await installEventSourceMock(page)
  await mockGlobalApis(page, {
    snapshot: SESSION_SNAPSHOT,
    onPrompt: async (route) => {
      await route.fulfill({ status: 409, json: { error: "Prompt rejected safely" } })
    },
  })
  await page.goto(`/session/${SESSION_ID}`)
  await emitEvents(page, [
    { seq: 0, type: "session_status", status: "active" },
    { seq: 1, type: "prompt_completed" },
  ])
  const composer = page.getByPlaceholder(/Send a prompt/)
  await composer.fill("Keep this draft")
  await composer.press("Enter")
  await expect(composer).toHaveValue("Keep this draft")
  await expect(page.getByText("Prompt rejected safely")).toBeVisible()
  await expect(page.getByRole("alert")).toContainText("Prompt rejected safely")
})

test("Failed cancellation leaves the active prompt and cancel control available", async ({ page }) => {
  const cancelGate = Promise.withResolvers<void>()
  await installEventSourceMock(page)
  await mockGlobalApis(page, {
    snapshot: SESSION_SNAPSHOT,
    onCancel: async (route) => {
      await cancelGate.promise
      await route.fulfill({ status: 503, json: { error: "Cancel request failed safely" } })
    },
  })
  await page.goto(`/session/${SESSION_ID}`)
  await emitEvents(page, [
    { seq: 0, type: "session_status", status: "active" },
    { seq: 1, type: "prompt_sent", message: "Existing active prompt" },
  ])
  const cancel = page.getByRole("button", { name: "Cancel prompt" })
  await cancel.click()
  await expect(cancel).toBeDisabled()
  cancelGate.resolve()
  await expect(page.getByText("Cancel request failed safely")).toBeVisible()
  await expect(page.getByRole("button", { name: "Cancel prompt" })).toBeVisible()
  await expect(page.getByLabel("Assistant is responding")).toBeVisible()
  await expect(page.getByRole("alert")).toContainText("Cancel request failed safely")
})

test("Acknowledged cancellation ends the active prompt and fatal failure disables actions", async ({ page }) => {
  await installEventSourceMock(page)
  await mockGlobalApis(page, {
    snapshot: SESSION_SNAPSHOT,
    onCancel: async (route) => {
      await route.fulfill({ status: 202, json: { accepted: true } })
      await emitEvents(page, [{ seq: 2, type: "prompt_cancelled" }])
    },
  })
  await page.goto(`/session/${SESSION_ID}`)
  await emitEvents(page, [
    { seq: 0, type: "session_status", status: "active" },
    { seq: 1, type: "prompt_sent", message: "Cancel this prompt" },
  ])
  await page.getByRole("button", { name: "Cancel prompt" }).click()
  await expect(page.getByText("Prompt cancelled")).toBeVisible()
  await expect(page.getByRole("button", { name: "Cancel prompt" })).toHaveCount(0)
  await expect(page.getByLabel("Assistant is responding")).toHaveCount(0)
  await emitEvents(page, [
    { seq: 3, type: "session_error", message: "Safe fatal error" },
    { seq: 4, type: "session_closed", code: 1 },
  ])
  await expect(page.locator(".acp-status[role='alert']")).toHaveText("Safe fatal error")
  await expect(page.getByPlaceholder(/Send a prompt/)).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Cancel prompt" })).toHaveCount(0)
})

test("ACP tool calls expand with status and permission requests post the selected option", async ({ page }) => {
  const rejectOptionId = "reject-option-exact-42"
  let permissionRequest: { method: string; url: string; payload: unknown } | undefined
  await installEventSourceMock(page)
  await mockGlobalApis(page, {
    snapshot: SESSION_SNAPSHOT,
    onPermission: async (route) => {
      const request = route.request()
      permissionRequest = {
        method: request.method(),
        url: request.url(),
        payload: request.postDataJSON(),
      }
      await route.fulfill({ status: 202, json: { accepted: true } })
    },
  })
  await page.goto(`/session/${SESSION_ID}`)
  await emitEvents(page, [
    { seq: 0, type: "session_status", status: "active" },
    { seq: 1, type: "prompt_completed" },
    {
      seq: 2,
      type: "tool_call",
      toolCallId: "read-source-1",
      name: "read_source_file",
      title: "Read source file",
      status: "pending",
      rawInput: { path: "src/permission-check.ts" },
    },
    {
      seq: 3,
      type: "tool_call_update",
      toolCallId: "read-source-1",
      name: "read_source_file",
      title: "Read source file",
      status: "completed",
      rawInput: { path: "src/permission-check.ts" },
      rawOutput: { content: "TOOL_OUTPUT_READ_MARKER" },
    },
    {
      seq: 4,
      type: "tool_call",
      toolCallId: "delete-release-1",
      name: "delete_release",
      title: "Delete release",
      status: "pending",
      rawInput: { release: "release-9" },
    },
  ])

  const permissionActions = page.getByRole("button", {
    name: /^(Allow once|Allow always|Reject once|Reject always)$/,
  })
  const denyCancelAction = page.getByRole("button", { name: /deny|cancel/i })
  await expect(permissionActions).toHaveCount(0)
  await expect(denyCancelAction).toHaveCount(0)

  const completedTool = page.getByRole("button", { name: /Read source file/ })
  await expect(completedTool).toContainText(/completed/i)
  await completedTool.click()
  await expect(page.getByText("src/permission-check.ts")).toBeVisible()
  await expect(page.getByText("TOOL_OUTPUT_READ_MARKER")).toBeVisible()

  const pendingTool = page.getByRole("button", { name: /Delete release/ })
  await expect(pendingTool).toContainText(/pending/i)

  await emitEvents(page, [
    {
      seq: 5,
      type: "permission_request",
      requestId: "permission-request-42",
      title: "Delete release",
      toolCall: {
        toolCallId: "delete-release-1",
        title: "Delete release",
        kind: "delete",
        status: "pending",
        rawInput: { release: "release-9" },
      },
      options: [
        { optionId: "allow-option-exact-17", name: "Allow once", kind: "allow_once" },
        { optionId: "allow-option-exact-18", name: "Allow always", kind: "allow_always" },
        { optionId: rejectOptionId, name: "Reject once", kind: "reject_once" },
        { optionId: "reject-option-exact-19", name: "Reject always", kind: "reject_always" },
      ],
    },
  ])
  await expect(permissionActions).toHaveCount(4)
  await expect(page.getByRole("button", { name: "Allow once" })).toBeVisible()
  await expect(page.getByRole("button", { name: "Allow always" })).toBeVisible()
  await expect(page.getByRole("button", { name: "Reject always" })).toBeVisible()
  await expect(denyCancelAction).toBeVisible()
  const rejectOnce = page.getByRole("button", { name: "Reject once" })
  await expect(rejectOnce).toBeVisible()
  await rejectOnce.click()
  await expect.poll(() => permissionRequest).toBeDefined()
  expect(permissionRequest?.url).toContain(`/permissions/permission-request-42`)
  expect(permissionRequest?.payload).toEqual({ optionId: rejectOptionId })

  await emitEvents(page, [
    {
      seq: 6,
      type: "permission_resolved",
      requestId: "permission-request-42",
      outcome: { outcome: "selected", optionId: rejectOptionId },
    },
    {
      seq: 7,
      type: "tool_call_update",
      toolCallId: "delete-release-1",
      name: "delete_release",
      title: "Delete release",
      status: "failed",
      rawInput: { release: "release-9" },
      rawOutput: { error: "Permission denied by user" },
    },
    { seq: 8, type: "session_error", message: "AGENT_ERROR_MARKER" },
  ])
  await expect(permissionActions).toHaveCount(0)
  await expect(denyCancelAction).toHaveCount(0)
  const failedTool = page.getByRole("button", { name: /Delete release/ })
  await expect(failedTool).toContainText(/failed/i)
  await failedTool.click()
  await expect(page.getByText("release-9")).toBeVisible()
  await expect(page.getByText("Permission denied by user")).toBeVisible()
  await expect(page.getByRole("alert")).toContainText("AGENT_ERROR_MARKER")
})
test("ACP session exposes only advertised model, mode, and effort options and live agent commands", async ({ page }) => {
  const advertisedSnapshot: AcpSession = {
    ...SESSION_SNAPSHOT,
    modes: {
      availableModes: [
        { id: "mode-ask-exact", name: "Ask" },
        { id: "mode-plan-exact", name: "Plan" },
      ],
      currentModeId: "mode-ask-exact",
    },
    configOptions: [
      {
        id: "model-config-exact",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "model-balanced",
        options: [
          { value: "model-balanced", name: "Balanced" },
          { value: "model-fast", name: "Fast" },
        ],
      },
      {
        id: "thought-level-config-exact",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "context-config-unrelated",
        name: "Context window",
        category: "model_config",
        type: "select",
        currentValue: "large",
        options: [
          { value: "small", name: "Small" },
          { value: "large", name: "Large" },
        ],
      },
    ],
  }
  const postedOptions: Array<{ method: string; pathname: string; payload: unknown }> = []
  const captureOptionPost = async (route: Route) => {
    const request = route.request()
    postedOptions.push({
      method: request.method(),
      pathname: new URL(request.url()).pathname,
      payload: request.postDataJSON(),
    })
    await route.fulfill({ status: 202, json: { accepted: true } })
  }

  await installEventSourceMock(page)
  await mockGlobalApis(page, {
    snapshot: advertisedSnapshot,
    onMode: captureOptionPost,
    onConfigOption: captureOptionPost,
  })
  await page.goto(`/session/${SESSION_ID}`)

  const model = page.getByLabel("Model")
  const mode = page.getByLabel("Mode", { exact: true })
  const effort = page.getByLabel("Reasoning effort")
  await expect(model).toBeVisible()
  await expect(mode).toBeVisible()
  await expect(effort).toBeVisible()
  await expect(model.locator("option")).toHaveText(["Balanced", "Fast"])
  await expect(mode.locator("option")).toHaveText(["Ask", "Plan"])
  await expect(effort.locator("option")).toHaveText(["Low", "Medium", "High"])
  await expect(model).toHaveValue("model-balanced")
  await expect(mode).toHaveValue("mode-ask-exact")
  await expect(effort).toHaveValue("medium")
  await expect(page.getByRole("combobox")).toHaveCount(3)
  await expect(page.getByLabel("Context window")).toHaveCount(0)
  await expect(page.getByText(/private reasoning/i)).toHaveCount(0)

  await model.selectOption("model-fast")
  await mode.selectOption("mode-plan-exact")
  await effort.selectOption("high")
  await expect.poll(() => postedOptions).toHaveLength(3)
  expect(postedOptions).toEqual([
    {
      method: "POST",
      pathname: `/api/acp/sessions/${SESSION_ID}/config-option`,
      payload: { configId: "model-config-exact", value: "model-fast" },
    },
    {
      method: "POST",
      pathname: `/api/acp/sessions/${SESSION_ID}/mode`,
      payload: { modeId: "mode-plan-exact" },
    },
    {
      method: "POST",
      pathname: `/api/acp/sessions/${SESSION_ID}/config-option`,
      payload: { configId: "thought-level-config-exact", value: "high" },
    },
  ])

  await emitEvents(page, [
    { seq: 0, type: "session_status", status: "active" },
    { seq: 1, type: "current_mode_update", currentModeId: "mode-ask-exact" },
    {
      seq: 2,
      type: "config_option_update",
      configOptions: [
        {
          id: "model-config-exact",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "model-balanced",
          options: [
            { value: "model-balanced", name: "Balanced" },
            { value: "model-fast", name: "Fast" },
          ],
        },
        {
          id: "thought-level-config-exact",
          name: "Reasoning effort",
          category: "thought_level",
          type: "select",
          currentValue: "low",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
        {
          id: "context-config-unrelated",
          name: "Context window",
          category: "model_config",
          type: "select",
          currentValue: "large",
          options: [
            { value: "small", name: "Small" },
            { value: "large", name: "Large" },
          ],
        },
      ],
    },
  ])
  await expect(model).toHaveValue("model-balanced")
  await expect(mode).toHaveValue("mode-ask-exact")
  await expect(effort).toHaveValue("low")

  const composer = page.getByPlaceholder(/Send a prompt/)
  const commandSuggestions = page.locator('[role="listbox"]')
  await composer.fill("/rev")
  await emitEvents(page, [
    {
      seq: 3,
      type: "available_commands_update",
      availableCommands: [
        { name: "review", description: "Review the current changes" },
        { name: "explain", description: "Explain the current code" },
      ],
    },
  ])
  await expect(commandSuggestions).toBeVisible()
  await expect(commandSuggestions.getByRole("option")).toHaveCount(1)
  await expect(commandSuggestions.getByRole("option", { name: /^\/review\b/i })).toBeVisible()
  await expect(commandSuggestions.getByRole("option", { name: /^\/explain\b/i })).toHaveCount(0)
  await expect(commandSuggestions.getByRole("option", { name: /BMAD|create-prd/i })).toHaveCount(0)
  await expect(page.getByText(/BMAD skills/i)).toHaveCount(0)

  await emitEvents(page, [
    {
      seq: 4,
      type: "available_commands_update",
      availableCommands: [{ name: "ship", description: "Ship the current change" }],
    },
  ])
  await expect(commandSuggestions.getByRole("option")).toHaveCount(0)
  await expect(commandSuggestions.getByRole("option", { name: /^\/review\b/i })).toHaveCount(0)
  await composer.fill("/")
  await expect(commandSuggestions).toBeVisible()
  await expect(commandSuggestions.getByRole("option")).toHaveCount(1)
  const shipCommand = commandSuggestions.getByRole("option", { name: /^\/ship\b/i })
  await expect(shipCommand).toBeVisible()
  await shipCommand.click()
  await expect(composer).toHaveValue(/^\/ship\s?$/)
})
