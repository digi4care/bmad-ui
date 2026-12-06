import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  HarnessRegistry,
  type HarnessSecretStore,
  HarnessSecretUnavailableError,
  HarnessValidationError,
  OsKeyringSecretStore,
} from "./harness-registry.ts"

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  )
})

function createSecretStore(): HarnessSecretStore {
  const values = new Map<string, string>()
  const keyFor = (id: string, name: string) => `${id}\0${name}`
  return {
    async set(id, name, value) {
      values.set(keyFor(id, name), value)
      return "system"
    },
    async get(id, name, storage) {
      return storage === "system" ? (values.get(keyFor(id, name)) ?? null) : null
    },
    async has(id, name, storage) {
      return storage === "system" || values.has(keyFor(id, name))
    },
    async delete(id, name) {
      values.delete(keyFor(id, name))
    },
  }
}

async function createConfigDirectory(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-harness-registry-"))
  temporaryRoots.push(root)
  return root
}

describe("harness registry", () => {
  it("persists non-secret settings and references secrets only through the vault", async () => {
    const configDir = await createConfigDirectory()
    const secretStore = createSecretStore()
    const secret = "not-in-config-plaintext"
    const registry = new HarnessRegistry({ configDir, secretStore })
    const created = await registry.create({
      label: "Local ACP",
      command: "node",
      args: ["agent.mjs"],
      cwd: "agents",
      enabled: true,
      env: { API_TOKEN: secret },
    })

    expect(created.env).toEqual([{ name: "API_TOKEN", configured: true, storage: "system" }])
    const config = await readFile(path.join(configDir, "harnesses.json"), "utf8")
    expect(config).toContain("Local ACP")
    expect(config).toContain("API_TOKEN")
    expect(config).not.toContain(secret)

    const restored = new HarnessRegistry({ configDir, secretStore })
    await expect(restored.list()).resolves.toEqual([created])
    await expect(restored.getRuntimeConfig(created.id)).resolves.toMatchObject({
      command: "node",
      env: { API_TOKEN: secret },
    })
  })

  it("keeps secrets session-only when the OS store is unavailable and requires re-entry after restart", async () => {
    const configDir = await createConfigDirectory()
    const secret = "memory-only-value"
    const createSessionSecretStore = (): HarnessSecretStore => {
      const values = new Map<string, string>()
      const keyFor = (id: string, name: string) => `${id}\0${name}`
      return {
        async set(id, name, value) {
          values.set(keyFor(id, name), value)
          return "session"
        },
        async get(id, name, storage) {
          return storage === "session" ? (values.get(keyFor(id, name)) ?? null) : null
        },
        async has(id, name, storage) {
          return storage === "session" && values.has(keyFor(id, name))
        },
        async delete(id, name) {
          values.delete(keyFor(id, name))
        },
      }
    }
    const registry = new HarnessRegistry({
      configDir,
      secretStore: createSessionSecretStore(),
    })
    const created = await registry.create({
      label: "Session secret",
      command: "agent",
      env: { API_TOKEN: secret },
    })

    expect(created.env).toEqual([{ name: "API_TOKEN", configured: true, storage: "session" }])
    const config = await readFile(path.join(configDir, "harnesses.json"), "utf8")
    expect(config).not.toContain(secret)

    const restored = new HarnessRegistry({
      configDir,
      secretStore: createSessionSecretStore(),
    })
    const [restoredEntry] = await restored.list()
    expect(restoredEntry?.env).toEqual([
      { name: "API_TOKEN", configured: false, storage: "session" },
    ])
    await expect(restored.getRuntimeConfig(created.id)).rejects.toBeInstanceOf(
      HarnessSecretUnavailableError
    )
  })

  it("uses process memory when the OS keyring cannot be loaded", async () => {
    const secret = "current-process-only"
    const unavailableKeyring = async () => {
      throw new Error("native keyring unavailable")
    }
    const store = new OsKeyringSecretStore(unavailableKeyring)

    await expect(store.set("harness-1", "API_TOKEN", secret)).resolves.toBe("session")
    await expect(store.get("harness-1", "API_TOKEN", "session")).resolves.toBe(secret)
    await expect(store.has("harness-1", "API_TOKEN", "session")).resolves.toBe(true)

    const restartedStore = new OsKeyringSecretStore(unavailableKeyring)
    await expect(restartedStore.get("harness-1", "API_TOKEN", "session")).resolves.toBeNull()
  })

  it("preserves blank secrets, removes cleared secrets, and deletes the harness", async () => {
    const registry = new HarnessRegistry({
      configDir: await createConfigDirectory(),
      secretStore: createSecretStore(),
    })
    const created = await registry.create({
      label: "Local ACP",
      command: "agent",
      args: [],
      cwd: null,
      enabled: true,
      env: { API_TOKEN: "keep-this-secret" },
    })
    const base = {
      label: "Updated ACP",
      command: "agent",
      args: ["--stdio"],
      cwd: null,
      enabled: false,
    }

    await registry.update(created.id, { ...base, env: { API_TOKEN: null } })
    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({
      enabled: false,
      env: { API_TOKEN: "keep-this-secret" },
    })
    const cleared = await registry.update(created.id, { ...base, env: {} })
    expect(cleared.env).toEqual([])
    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({ env: {} })
    await expect(registry.remove(created.id)).resolves.toBe(true)
    await expect(registry.list()).resolves.toEqual([])
  })

  it("toggles enabled state without changing command or saved secrets", async () => {
    const secret = "toggle-must-not-clear-secrets"
    const registry = new HarnessRegistry({
      configDir: await createConfigDirectory(),
      secretStore: createSecretStore(),
    })
    const created = await registry.create({
      label: "Toggle ACP",
      command: "agent",
      args: ["--stdio"],
      cwd: null,
      enabled: false,
      env: { API_TOKEN: secret },
    })

    const enabled = await registry.setEnabled(created.id, true)
    expect(enabled.enabled).toBe(true)
    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({
      command: "agent",
      args: ["--stdio"],
      enabled: true,
      env: { API_TOKEN: secret },
    })

    const disabled = await registry.setEnabled(created.id, false)
    expect(disabled.enabled).toBe(false)
    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({
      enabled: false,
      env: { API_TOKEN: secret },
    })
  })

  it("rejects unsafe working directories and environment variable names", async () => {
    const registry = new HarnessRegistry({
      configDir: await createConfigDirectory(),
      secretStore: createSecretStore(),
    })
    const base = { label: "Agent", command: "agent", env: {} }

    await expect(registry.create({ ...base, cwd: "../outside" })).rejects.toBeInstanceOf(
      HarnessValidationError
    )
    await expect(registry.create({ ...base, env: { "API TOKEN": "x" } })).rejects.toBeInstanceOf(
      HarnessValidationError
    )
    await expect(
      registry.create({ ...base, env: { API_TOKEN: "x", api_token: "y" } })
    ).rejects.toBeInstanceOf(HarnessValidationError)
    await expect(registry.create({ ...base, env: { API_TOKEN: "x\0y" } })).rejects.toBeInstanceOf(
      HarnessValidationError
    )
  })
})
