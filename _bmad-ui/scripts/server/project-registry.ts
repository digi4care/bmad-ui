import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { resolveProjectIdentity, resolveUserDirectories } from "./platform-paths.ts"

export interface ProjectRecord {
  id: string
  path: string
  name: string
  lastOpenedAt: string
}

export interface ProjectRegistryState {
  activeProjectId: string | null
  recentProjects: ProjectRecord[]
}

export interface ProjectRegistryOptions {
  dataDir?: string
  now?: () => Date
  maxRecentProjects?: number
}

const REGISTRY_FILENAME = "project-registry.json"
const DEFAULT_RECENT_LIMIT = 10

export class ProjectRegistry {
  private state: ProjectRegistryState = { activeProjectId: null, recentProjects: [] }
  private loaded = false
  private pendingMutation: Promise<void> = Promise.resolve()

  private readonly dataDir: string
  private readonly now: () => Date
  private readonly maxRecentProjects: number

  constructor(options: ProjectRegistryOptions = {}) {
    this.dataDir = options.dataDir ?? resolveUserDirectories().dataDir
    this.now = options.now ?? (() => new Date())
    this.maxRecentProjects = options.maxRecentProjects ?? DEFAULT_RECENT_LIMIT
    if (!Number.isInteger(this.maxRecentProjects) || this.maxRecentProjects < 1) {
      throw new Error("maxRecentProjects must be a positive integer")
    }
  }

  async load(): Promise<ProjectRegistryState> {
    if (!this.loaded) {
      try {
        const registry = parseRegistry(await readFile(this.registryPath, "utf8"))
        this.state = {
          activeProjectId: registry.activeProjectId,
          recentProjects: registry.recentProjects.slice(0, this.maxRecentProjects),
        }
      } catch (error) {
        if (!isMissingFile(error)) throw error
        this.state = { activeProjectId: null, recentProjects: [] }
      }
      this.loaded = true
    }
    return this.getState()
  }

  getState(): ProjectRegistryState {
    this.requireLoaded()
    return {
      activeProjectId: this.state.activeProjectId,
      recentProjects: this.state.recentProjects.map((project) => ({ ...project })),
    }
  }

  async open(selectedPath: string): Promise<ProjectRecord> {
    return this.mutate(async () => {
      const canonicalPath = await resolveProjectIdentity(selectedPath)
      return this.recordProject(canonicalPath)
    })
  }

  async activate(id: string): Promise<ProjectRecord> {
    return this.mutate(async () => {
      const project = this.state.recentProjects.find((entry) => entry.id === id)
      if (!project) throw new Error(`Unknown project: ${id}`)

      let canonicalPath: string
      try {
        canonicalPath = await resolveProjectIdentity(project.path)
      } catch (error) {
        throw new Error(`Project is no longer available at its saved path: ${project.path}`, {
          cause: error,
        })
      }
      if (canonicalPath !== project.id) {
        throw new Error(`Project identity changed at its saved path: ${project.path}`)
      }
      return this.recordProject(canonicalPath)
    })
  }

  private get registryPath() {
    return join(this.dataDir, REGISTRY_FILENAME)
  }

  private async mutate<T>(operation: () => Promise<T>): Promise<T> {
    await this.load()
    const result = this.pendingMutation.then(async () => {
      const previousState = this.getState()
      try {
        const value = await operation()
        await this.persist()
        return value
      } catch (error) {
        this.state = previousState
        throw error
      }
    })
    this.pendingMutation = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  private recordProject(canonicalPath: string): ProjectRecord {
    const openedAt = this.now().toISOString()
    const project: ProjectRecord = {
      id: canonicalPath,
      path: canonicalPath,
      name: basename(canonicalPath) || canonicalPath,
      lastOpenedAt: openedAt,
    }
    this.state.recentProjects = [
      project,
      ...this.state.recentProjects.filter((entry) => entry.id !== canonicalPath),
    ].slice(0, this.maxRecentProjects)
    this.state.activeProjectId = canonicalPath
    return { ...project }
  }

  private async persist() {
    await mkdir(this.dataDir, { recursive: true })
    const temporaryPath = join(this.dataDir, `.${REGISTRY_FILENAME}.${randomUUID()}.tmp`)
    try {
      await writeFile(temporaryPath, `${JSON.stringify(this.state, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      })
      await rename(temporaryPath, this.registryPath)
    } catch (error) {
      await rm(temporaryPath, { force: true })
      throw error
    }
  }

  private requireLoaded() {
    if (!this.loaded) throw new Error("Project registry must be loaded before reading its state")
  }
}
let projectTransition = Promise.resolve()

export async function withProjectTransition<T>(operation: () => Promise<T>): Promise<T> {
  const previous = projectTransition
  let release: () => void = () => {}
  projectTransition = new Promise<void>((resolve) => {
    release = resolve
  })
  await previous
  try {
    return await operation()
  } finally {
    release()
  }
}

export function createProjectRegistry(options: ProjectRegistryOptions = {}): ProjectRegistry {
  return new ProjectRegistry(options)
}

function parseRegistry(contents: string): ProjectRegistryState {
  const parsed: unknown = JSON.parse(contents)
  if (!parsed || typeof parsed !== "object") throw new Error("Invalid project registry")
  const candidate = parsed as Partial<ProjectRegistryState>
  if (
    !(candidate.activeProjectId === null || typeof candidate.activeProjectId === "string") ||
    !Array.isArray(candidate.recentProjects)
  ) {
    throw new Error("Invalid project registry")
  }

  const recentProjects = candidate.recentProjects.map((item): ProjectRecord => {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.id !== "string" ||
      typeof item.path !== "string" ||
      typeof item.name !== "string" ||
      typeof item.lastOpenedAt !== "string"
    ) {
      throw new Error("Invalid project registry entry")
    }
    return { id: item.id, path: item.path, name: item.name, lastOpenedAt: item.lastOpenedAt }
  })
  const uniqueProjects = [
    ...new Map(recentProjects.map((project) => [project.id, project])).values(),
  ].sort((left, right) => right.lastOpenedAt.localeCompare(left.lastOpenedAt))
  return {
    activeProjectId: candidate.activeProjectId,
    recentProjects: uniqueProjects,
  }
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT")
}
