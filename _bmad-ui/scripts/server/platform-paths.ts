import { createHash } from "node:crypto"
import { realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, posix, win32 } from "node:path"

export interface UserDirectoriesOptions {
  platform?: NodeJS.Platform
  homeDirectory?: string
  env?: NodeJS.ProcessEnv
}

export interface UserDirectories {
  configDir: string
  dataDir: string
}

const APP_DIRECTORY = "bmad-ui"

export function resolveUserDirectories({
  platform = process.platform,
  homeDirectory = homedir(),
  env = process.env,
}: UserDirectoriesOptions = {}): UserDirectories {
  if (platform === "win32") {
    const configBase = absoluteOrFallback(
      env.APPDATA,
      win32.join(homeDirectory, "AppData", "Roaming"),
      win32.isAbsolute,
      win32.resolve
    )
    const dataBase = absoluteOrFallback(
      env.LOCALAPPDATA,
      win32.join(homeDirectory, "AppData", "Local"),
      win32.isAbsolute,
      win32.resolve
    )

    return {
      configDir: win32.join(configBase, APP_DIRECTORY),
      dataDir: win32.join(dataBase, APP_DIRECTORY),
    }
  }

  if (platform === "darwin") {
    const appSupport = posix.join(homeDirectory, "Library", "Application Support", APP_DIRECTORY)
    return {
      configDir: posix.join(appSupport, "config"),
      dataDir: posix.join(appSupport, "data"),
    }
  }

  if (platform === "linux") {
    const configBase = absoluteOrFallback(
      env.XDG_CONFIG_HOME,
      posix.join(homeDirectory, ".config"),
      posix.isAbsolute,
      posix.resolve
    )
    const dataBase = absoluteOrFallback(
      env.XDG_DATA_HOME,
      posix.join(homeDirectory, ".local", "share"),
      posix.isAbsolute,
      posix.resolve
    )

    return {
      configDir: posix.join(configBase, APP_DIRECTORY),
      dataDir: posix.join(dataBase, APP_DIRECTORY),
    }
  }

  throw new Error(`Unsupported platform for user directories: ${platform}`)
}

export async function resolveProjectIdentity(selectedPath: string): Promise<string> {
  if (!isAbsolute(selectedPath)) {
    throw new Error("Project path must be an absolute path")
  }

  const canonicalPath = await realpath(selectedPath)
  const details = await stat(canonicalPath)
  if (!details.isDirectory()) {
    throw new Error(`Selected project path is not a directory: ${selectedPath}`)
  }

  return canonicalPath
}

export interface ProjectDataDirectoryOptions {
  dataDir?: string
  platform?: NodeJS.Platform
}

export function resolveProjectDataDirectory(
  projectIdentity: string,
  {
    dataDir = resolveUserDirectories().dataDir,
    platform = process.platform,
  }: ProjectDataDirectoryOptions = {}
): string {
  const identity = platform === "win32" ? projectIdentity.toLowerCase() : projectIdentity
  const projectKey = createHash("sha256").update(identity).digest("hex")
  return join(dataDir, "projects", projectKey)
}

function absoluteOrFallback(
  candidate: string | undefined,
  fallback: string,
  isAbsolute: (path: string) => boolean,
  resolve: (...paths: string[]) => string
): string {
  return candidate && isAbsolute(candidate) ? resolve(candidate) : fallback
}
