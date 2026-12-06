import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { resolveUserDirectories } from "./platform-paths.ts"

const APP_SECRET_SERVICE = "bmad-ui-acp-harness"
const CONFIG_FILE = "harnesses.json"
const MAX_ENVIRONMENT_BYTES = 64 * 1024
const SECRET_STORAGE_SCHEMA = z.enum(["system", "session"])
const STORED_HARNESS_SCHEMA = z.object({
  id: z.string().uuid(),
  label: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string().nullable(),
  enabled: z.boolean(),
  secrets: z.record(z.string(), SECRET_STORAGE_SCHEMA),
})
const REGISTRY_SCHEMA = z.object({
  version: z.literal(1),
  harnesses: z.array(STORED_HARNESS_SCHEMA),
})
const HARNESS_INPUT_SCHEMA = z.object({
  label: z.string().trim().min(1).max(100),
  command: z.string().trim().min(1).max(2048),
  args: z.array(z.string().max(8192)).max(128).default([]),
  cwd: z.string().max(2048).nullable().default(null),
  enabled: z.boolean().default(true),
  env: z.record(z.string(), z.string().nullable()).default({}),
})

export type SecretStorageMode = z.infer<typeof SECRET_STORAGE_SCHEMA>
export type HarnessEnvironmentSummary = {
  name: string
  configured: boolean
  storage: SecretStorageMode
}
export type HarnessSummary = {
  id: string
  label: string
  command: string
  args: string[]
  cwd: string | null
  enabled: boolean
  env: HarnessEnvironmentSummary[]
}
export type HarnessRuntimeConfig = Omit<z.infer<typeof STORED_HARNESS_SCHEMA>, "secrets"> & {
  env: Record<string, string>
}

export class HarnessValidationError extends Error {
  constructor() {
    super("Invalid harness configuration")
    this.name = "HarnessValidationError"
  }
}

export class HarnessNotFoundError extends Error {
  constructor() {
    super("Harness not found")
    this.name = "HarnessNotFoundError"
  }
}

export class HarnessSecretUnavailableError extends Error {
  constructor() {
    super("A configured secret is unavailable. Re-enter the value in Settings.")
    this.name = "HarnessSecretUnavailableError"
  }
}

export interface HarnessSecretStore {
  set(harnessId: string, name: string, value: string): Promise<SecretStorageMode>
  get(harnessId: string, name: string, storage: SecretStorageMode): Promise<string | null>
  has(harnessId: string, name: string, storage: SecretStorageMode): Promise<boolean>
  delete(harnessId: string, name: string, storage: SecretStorageMode): Promise<void>
  restore?(
    harnessId: string,
    name: string,
    value: string,
    storage: SecretStorageMode
  ): Promise<void>
}

export interface HarnessRegistryOptions {
  configDir?: string
  secretStore?: HarnessSecretStore
}

export class HarnessRegistry {
  private readonly configPath: string
  private readonly secretStore: HarnessSecretStore
  private mutationQueue: Promise<void> = Promise.resolve()

  constructor(options: HarnessRegistryOptions = {}) {
    this.configPath = path.join(
      options.configDir ?? resolveUserDirectories().configDir,
      CONFIG_FILE
    )
    this.secretStore = options.secretStore ?? new OsKeyringSecretStore()
  }

  async list(): Promise<HarnessSummary[]> {
    return this.mutate(async () => {
      const harnesses = await this.load()
      return Promise.all(harnesses.map((harness) => this.toSummary(harness)))
    })
  }

  async create(input: unknown): Promise<HarnessSummary> {
    return this.mutate(async () => {
      const harnesses = await this.load()
      const parsed = parseHarnessInput(input)
      const id = randomUUID()
      const secrets = await this.writeSecrets(id, parsed.env, {})
      const harness = {
        id,
        label: parsed.label,
        command: parsed.command,
        args: parsed.args,
        cwd: normalizeCwd(parsed.cwd),
        enabled: parsed.enabled,
        secrets,
      }
      harnesses.push(harness)
      try {
        await this.save(harnesses)
      } catch (error) {
        const cleanupErrors = await this.clearSecrets(id, secrets)
        if (cleanupErrors.length > 0) {
          throw new AggregateError(
            [error, ...cleanupErrors],
            "Harness creation failed and secret cleanup was incomplete",
            { cause: error }
          )
        }
        throw error
      }
      return this.toSummary(harness)
    })
  }

  async update(id: string, input: unknown): Promise<HarnessSummary> {
    return this.mutate(async () => {
      const harnesses = await this.load()
      const index = harnesses.findIndex((entry) => entry.id === id)
      if (index < 0) throw new HarnessNotFoundError()

      const parsed = parseHarnessInput(input)
      const previous = harnesses[index]
      const previousValues: Record<string, { storage: SecretStorageMode; value: string | null }> =
        {}
      const affectedSecretNames = new Set(
        Object.entries(parsed.env)
          .filter(([, value]) => value !== null)
          .map(([name]) => name)
      )
      for (const name of Object.keys(previous.secrets)) {
        if (!Object.hasOwn(parsed.env, name)) affectedSecretNames.add(name)
      }
      for (const name of affectedSecretNames) {
        const storage = previous.secrets[name]
        if (!storage) continue
        try {
          previousValues[name] = {
            storage,
            value: await this.secretStore.get(id, name, storage),
          }
        } catch (error) {
          if (storage !== "system" || !(error instanceof HarnessSecretUnavailableError)) {
            throw error
          }
          previousValues[name] = { storage, value: null }
        }
      }
      const secrets = await this.writeSecrets(id, parsed.env, previous.secrets)
      const updated = {
        ...previous,
        label: parsed.label,
        command: parsed.command,
        args: parsed.args,
        cwd: normalizeCwd(parsed.cwd),
        enabled: parsed.enabled,
        secrets,
      }

      harnesses[index] = updated
      try {
        await this.save(harnesses)
      } catch (error) {
        const rollbackErrors: unknown[] = []
        harnesses[index] = previous
        for (const [name, value] of Object.entries(parsed.env)) {
          if (value === null) continue
          const previousValue = previousValues[name]
          if (previousValue && previousValue.value !== null) {
            if (secrets[name] !== previousValue.storage) {
              try {
                await this.secretStore.delete(id, name, secrets[name])
              } catch (rollbackError) {
                rollbackErrors.push(rollbackError)
              }
            }
            try {
              await this.restoreSecret(id, name, previousValue.value, previousValue.storage)
            } catch (rollbackError) {
              rollbackErrors.push(rollbackError)
            }
          } else {
            try {
              await this.secretStore.delete(id, name, secrets[name])
            } catch (rollbackError) {
              rollbackErrors.push(rollbackError)
            }
          }
        }
        if (rollbackErrors.length > 0) {
          throw new AggregateError(
            [error, ...rollbackErrors],
            "Harness settings save failed and secret rollback was incomplete"
          )
        }
        throw error
      }
      const unavailableSystemSecrets = new Set(
        Object.entries(previousValues)
          .filter(
            ([name, value]) =>
              previous.secrets[name] === "system" &&
              value.value === null &&
              Object.hasOwn(parsed.env, name)
          )
          .map(([name]) => name)
      )
      try {
        await this.deleteRemovedSecrets(id, previous.secrets, secrets, unavailableSystemSecrets)
      } catch (error) {
        const rollbackErrors: unknown[] = []
        harnesses[index] = previous
        try {
          await this.save(harnesses)
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError)
        }
        for (const name of affectedSecretNames) {
          const previousValue = previousValues[name]
          const nextStorage = secrets[name]
          if (previousValue && previousValue.value !== null) {
            if (nextStorage && nextStorage !== previousValue.storage) {
              try {
                await this.secretStore.delete(id, name, nextStorage)
              } catch (rollbackError) {
                rollbackErrors.push(rollbackError)
              }
            }
            try {
              await this.restoreSecret(id, name, previousValue.value, previousValue.storage)
            } catch (rollbackError) {
              rollbackErrors.push(rollbackError)
            }
          } else if (nextStorage) {
            try {
              await this.secretStore.delete(id, name, nextStorage)
            } catch (rollbackError) {
              rollbackErrors.push(rollbackError)
            }
          }
        }
        if (rollbackErrors.length > 0) {
          throw new AggregateError(
            [error, ...rollbackErrors],
            "Harness settings cleanup failed and rollback was incomplete",
            { cause: error }
          )
        }
        throw error
      }
      return this.toSummary(updated)
    })
  }
  async setEnabled(id: string, enabled: boolean): Promise<HarnessSummary> {
    return this.mutate(async () => {
      const harnesses = await this.load()
      const harness = harnesses.find((entry) => entry.id === id)
      if (!harness) throw new HarnessNotFoundError()

      harness.enabled = enabled
      await this.save(harnesses)
      return this.toSummary(harness)
    })
  }

  async remove(id: string): Promise<boolean> {
    return this.mutate(async () => {
      const harnesses = await this.load()
      const index = harnesses.findIndex((entry) => entry.id === id)
      if (index < 0) return false
      const removed = harnesses[index]
      const secretValues = new Map<string, string>()
      for (const [name, storage] of Object.entries(removed.secrets)) {
        const value = await this.secretStore.get(id, name, storage)
        if (value !== null) secretValues.set(name, value)
      }

      harnesses.splice(index, 1)

      try {
        await this.save(harnesses)
      } catch (error) {
        harnesses.splice(index, 0, removed)
        throw error
      }

      const cleanupErrors = await this.clearSecrets(id, removed.secrets)
      if (cleanupErrors.length > 0) {
        const error =
          cleanupErrors.length === 1
            ? cleanupErrors[0]
            : new AggregateError(cleanupErrors, "Unable to delete harness secrets")
        const rollbackErrors: unknown[] = []
        for (const [name, value] of secretValues) {
          try {
            await this.restoreSecret(id, name, value, removed.secrets[name])
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError)
          }
        }
        harnesses.splice(index, 0, removed)
        try {
          await this.save(harnesses)
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError)
        }
        if (rollbackErrors.length > 0) {
          throw new AggregateError(
            [error, ...rollbackErrors],
            "Harness removal failed and rollback was incomplete",
            { cause: error }
          )
        }
        throw error
      }
      return true

    })
  }

  async getRuntimeConfig(id: string): Promise<HarnessRuntimeConfig> {
    return this.mutate(async () => {
      const harnesses = await this.load()
      const harness = harnesses.find((entry) => entry.id === id)
      if (!harness) throw new HarnessNotFoundError()

      const env: Record<string, string> = {}
      for (const [name, storage] of Object.entries(harness.secrets)) {
        const value = await this.secretStore.get(id, name, storage)
        if (value === null) throw new HarnessSecretUnavailableError()
        env[name] = value
      }

      return {
        id: harness.id,
        label: harness.label,
        command: harness.command,
        args: [...harness.args],
        cwd: harness.cwd,
        enabled: harness.enabled,
        env,
      }
    })
  }

  private async toSummary(harness: z.infer<typeof STORED_HARNESS_SCHEMA>): Promise<HarnessSummary> {
    const env = await Promise.all(
      Object.entries(harness.secrets).map(async ([name, storage]) => ({
        name,
        configured: await this.secretStore.has(harness.id, name, storage),
        storage,
      }))
    )
    return {
      id: harness.id,
      label: harness.label,
      command: harness.command,
      args: [...harness.args],
      cwd: harness.cwd,
      enabled: harness.enabled,
      env,
    }
  }

  private async writeSecrets(
    id: string,
    environment: Record<string, string | null>,
    previous: Record<string, SecretStorageMode>
  ): Promise<Record<string, SecretStorageMode>> {
    const next: Record<string, SecretStorageMode> = {}
    for (const [name, value] of Object.entries(environment)) {
      if (value === null) {
        if (previous[name]) next[name] = previous[name]
        continue
      }
      next[name] = await this.secretStore.set(id, name, value)
    }
    return next
  }

  private async deleteRemovedSecrets(
    id: string,
    previous: Record<string, SecretStorageMode>,
    next: Record<string, SecretStorageMode>,
    unavailableSystemSecrets: ReadonlySet<string> = new Set()
  ): Promise<void> {
    for (const [name, storage] of Object.entries(previous)) {
      if (next[name] !== storage && !unavailableSystemSecrets.has(name)) {
        await this.secretStore.delete(id, name, storage)
      }
    }
  }
  private async restoreSecret(
    id: string,
    name: string,
    value: string,
    storage: SecretStorageMode
  ): Promise<void> {
    if (this.secretStore.restore) {
      await this.secretStore.restore(id, name, value, storage)
      return
    }
    const restoredStorage = await this.secretStore.set(id, name, value)
    if (restoredStorage !== storage) {
      throw new Error("Unable to restore the previous secret storage mode")
    }
  }

  private async clearSecrets(
    id: string,
    secrets: Record<string, SecretStorageMode>
  ): Promise<unknown[]> {
    const errors: unknown[] = []
    for (const [name, storage] of Object.entries(secrets)) {
      try {
        await this.secretStore.delete(id, name, storage)
      } catch (error) {
        errors.push(error)
      }
    }
    return errors
  }

  private async load(): Promise<z.infer<typeof STORED_HARNESS_SCHEMA>[]> {
    let contents: string
    try {
      contents = await readFile(this.configPath, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new Error("Unable to read harness settings")
    }

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(contents)
    } catch {
      throw new Error("Harness settings are invalid JSON; no changes were saved")
    }
    const parsed = REGISTRY_SCHEMA.safeParse(parsedJson)
    if (!parsed.success) throw new Error("Harness settings are invalid; no changes were saved")
    return parsed.data.harnesses
  }

  private async save(harnesses: z.infer<typeof STORED_HARNESS_SCHEMA>[]): Promise<void> {
    const directory = path.dirname(this.configPath)
    const tempPath = `${this.configPath}.${process.pid}.${randomUUID()}.tmp`
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      await writeFile(tempPath, `${JSON.stringify({ version: 1, harnesses }, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      })
      await rename(tempPath, this.configPath)
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined)
      throw error
    }
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation)
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
}

type NativeKeyringEntry = {
  setPassword(value: string): Promise<void>
  getPassword(): Promise<string | null>
  deletePassword(): Promise<boolean>
}

type NativeKeyringEntryFactory = (harnessId: string, name: string) => Promise<NativeKeyringEntry>

export class OsKeyringSecretStore implements HarnessSecretStore {
  private readonly sessionSecrets = new Map<string, string>()

  private readonly createEntry: NativeKeyringEntryFactory

  async restore(
    harnessId: string,
    name: string,
    value: string,
    storage: SecretStorageMode
  ): Promise<void> {
    const key = this.memoryKey(harnessId, name)
    if (storage === "session") {
      this.sessionSecrets.set(key, value)
      return
    }
    const entry = await this.createEntry(harnessId, name)
    await entry.setPassword(value)
    this.sessionSecrets.delete(key)
  }

  constructor(createEntry: NativeKeyringEntryFactory = createNativeKeyringEntry) {
    this.createEntry = createEntry
  }

  async set(harnessId: string, name: string, value: string): Promise<SecretStorageMode> {
    const key = this.memoryKey(harnessId, name)
    try {
      const entry = await this.createEntry(harnessId, name)
      await entry.setPassword(value)
      this.sessionSecrets.delete(key)
      return "system"
    } catch {
      this.sessionSecrets.set(key, value)
      return "session"
    }
  }

  async get(harnessId: string, name: string, storage: SecretStorageMode): Promise<string | null> {
    const key = this.memoryKey(harnessId, name)
    if (storage === "session") return this.sessionSecrets.get(key) ?? null
    try {
      return await (await this.createEntry(harnessId, name)).getPassword()
    } catch {
      throw new HarnessSecretUnavailableError()
    }
  }

  async has(harnessId: string, name: string, storage: SecretStorageMode): Promise<boolean> {
    if (storage === "session") return this.sessionSecrets.has(this.memoryKey(harnessId, name))
    try {
      return (await (await this.createEntry(harnessId, name)).getPassword()) !== null
    } catch {
      return false
    }
  }

  async delete(harnessId: string, name: string, storage: SecretStorageMode): Promise<void> {
    const key = this.memoryKey(harnessId, name)
    if (storage === "session") {
      this.sessionSecrets.delete(key)
      return
    }
    try {
      await (await this.createEntry(harnessId, name)).deletePassword()
    } catch {
      throw new HarnessSecretUnavailableError()
    }
  }

  private memoryKey(harnessId: string, name: string): string {
    return `${harnessId}\0${name}`
  }
}

async function createNativeKeyringEntry(
  harnessId: string,
  name: string
): Promise<NativeKeyringEntry> {
  // Load lazily so missing platform-native bindings fall back to session memory.
  const { AsyncEntry } = await import("@napi-rs/keyring")
  const options =
    process.platform === "linux" ? { linux: { store: "secret-service" as const } } : undefined
  return new AsyncEntry(APP_SECRET_SERVICE, `${harnessId}:${name}`, options)
}

function parseHarnessInput(input: unknown): z.infer<typeof HARNESS_INPUT_SCHEMA> {
  const result = HARNESS_INPUT_SCHEMA.safeParse(input)
  if (!result.success) throw new HarnessValidationError()

  const { command, args, cwd, env } = result.data
  if (
    command.includes("\0") ||
    args.some((argument) => argument.includes("\0")) ||
    !isSafeRelativeCwd(cwd)
  ) {
    throw new HarnessValidationError()
  }

  const seenEnvironmentNames = new Set<string>()
  const environmentBytes = Object.entries(env).reduce((total, [name, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new HarnessValidationError()
    const normalizedName = name.toUpperCase()
    if (value?.includes("\0")) throw new HarnessValidationError()
    if (seenEnvironmentNames.has(normalizedName)) throw new HarnessValidationError()
    seenEnvironmentNames.add(normalizedName)
    return total + Buffer.byteLength(name) + (value === null ? 0 : Buffer.byteLength(value))
  }, 0)
  if (Object.keys(env).length > 128 || environmentBytes > MAX_ENVIRONMENT_BYTES) {
    throw new HarnessValidationError()
  }

  return result.data
}

function isSafeRelativeCwd(value: string | null): boolean {
  if (value === null || value === "") return true
  if (
    value.includes("\0") ||
    path.isAbsolute(value) ||
    path.posix.isAbsolute(value) ||
    path.win32.isAbsolute(value)
  ) {
    return false
  }
  return !value.split(/[\\/]+/).includes("..")
}

function normalizeCwd(value: string | null): string | null {
  return value === "" ? null : value
}
