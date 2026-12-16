import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  HarnessRegistry,
  type HarnessSecretStore,
  HarnessSecretUnavailableError,
  HarnessValidationError,
  OsKeyringSecretStore,
} from "./harness-registry.ts";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

function createSecretStore(): HarnessSecretStore {
  const values = new Map<string, string>();
  const keyFor = (id: string, name: string) => `${id}\0${name}`;
  return {
    async set(id, name, value) {
      values.set(keyFor(id, name), value);
      return "system";
    },
    async get(id, name, storage) {
      return storage === "system" ? (values.get(keyFor(id, name)) ?? null) : null;
    },
    async has(id, name, storage) {
      return storage === "system" || values.has(keyFor(id, name));
    },
    async delete(id, name) {
      values.delete(keyFor(id, name));
    },
  };
}

async function createConfigDirectory(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-harness-registry-"));
  temporaryRoots.push(root);
  return root;
}

describe("harness registry", () => {
  it("persists non-secret settings and references secrets only through the vault", async () => {
    const configDir = await createConfigDirectory();
    const secretStore = createSecretStore();
    const secret = "not-in-config-plaintext";
    const registry = new HarnessRegistry({ configDir, secretStore });
    const created = await registry.create({
      label: "Local ACP",
      command: "node",
      args: ["agent.mjs"],
      cwd: "agents",
      enabled: true,
      env: { API_TOKEN: secret },
    });

    expect(created.env).toEqual([{ name: "API_TOKEN", configured: true, storage: "system" }]);
    const config = await readFile(path.join(configDir, "harnesses.json"), "utf8");
    expect(config).toContain("Local ACP");
    expect(config).toContain("API_TOKEN");
    expect(config).not.toContain(secret);

    const restored = new HarnessRegistry({ configDir, secretStore });
    await expect(restored.list()).resolves.toEqual([created]);
    await expect(restored.getRuntimeConfig(created.id)).resolves.toMatchObject({
      command: "node",
      env: { API_TOKEN: secret },
    });
  });

  it("keeps secrets session-only when the OS store is unavailable and requires re-entry after restart", async () => {
    const configDir = await createConfigDirectory();
    const secret = "memory-only-value";
    const createSessionSecretStore = (): HarnessSecretStore => {
      const values = new Map<string, string>();
      const keyFor = (id: string, name: string) => `${id}\0${name}`;
      return {
        async set(id, name, value) {
          values.set(keyFor(id, name), value);
          return "session";
        },
        async get(id, name, storage) {
          return storage === "session" ? (values.get(keyFor(id, name)) ?? null) : null;
        },
        async has(id, name, storage) {
          return storage === "session" && values.has(keyFor(id, name));
        },
        async delete(id, name) {
          values.delete(keyFor(id, name));
        },
      };
    };
    const registry = new HarnessRegistry({
      configDir,
      secretStore: createSessionSecretStore(),
    });
    const created = await registry.create({
      label: "Session secret",
      command: "agent",
      env: { API_TOKEN: secret },
    });

    expect(created.env).toEqual([{ name: "API_TOKEN", configured: true, storage: "session" }]);
    const config = await readFile(path.join(configDir, "harnesses.json"), "utf8");
    expect(config).not.toContain(secret);

    const restored = new HarnessRegistry({
      configDir,
      secretStore: createSessionSecretStore(),
    });
    const [restoredEntry] = await restored.list();
    expect(restoredEntry?.env).toEqual([
      { name: "API_TOKEN", configured: false, storage: "session" },
    ]);
    await expect(restored.getRuntimeConfig(created.id)).rejects.toBeInstanceOf(
      HarnessSecretUnavailableError,
    );
  });

  it("uses process memory when the OS keyring cannot be loaded", async () => {
    const secret = "current-process-only";
    const unavailableKeyring = async () => {
      throw new Error("native keyring unavailable");
    };
    const store = new OsKeyringSecretStore(unavailableKeyring);

    await expect(store.set("harness-1", "API_TOKEN", secret)).resolves.toBe("session");
    await expect(store.get("harness-1", "API_TOKEN", "session")).resolves.toBe(secret);
    await expect(store.has("harness-1", "API_TOKEN", "session")).resolves.toBe(true);

    const restartedStore = new OsKeyringSecretStore(unavailableKeyring);
    await expect(restartedStore.get("harness-1", "API_TOKEN", "session")).resolves.toBeNull();
  });
  it("reports system secrets as configured only when the keyring credential exists", async () => {
    let credential: string | null = null;
    const store = new OsKeyringSecretStore(async () => ({
      async setPassword(value) {
        credential = value;
      },
      async getPassword() {
        return credential;
      },
      async deletePassword() {
        credential = null;
        return true;
      },
    }));

    await expect(store.has("harness-1", "API_TOKEN", "system")).resolves.toBe(false);
    await store.set("harness-1", "API_TOKEN", "secret-value");
    await expect(store.has("harness-1", "API_TOKEN", "system")).resolves.toBe(true);
    expect(credential).toBe("secret-value");
  });

  it("preserves blank secrets, removes cleared secrets, and deletes the harness", async () => {
    const registry = new HarnessRegistry({
      configDir: await createConfigDirectory(),
      secretStore: createSecretStore(),
    });
    const created = await registry.create({
      label: "Local ACP",
      command: "agent",
      args: [],
      cwd: null,
      enabled: true,
      env: { API_TOKEN: "keep-this-secret" },
    });
    const base = {
      label: "Updated ACP",
      command: "agent",
      args: ["--stdio"],
      cwd: null,
      enabled: false,
    };

    await registry.update(created.id, { ...base, env: { API_TOKEN: null } });
    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({
      enabled: false,
      env: { API_TOKEN: "keep-this-secret" },
    });
    const cleared = await registry.update(created.id, { ...base, env: {} });
    expect(cleared.env).toEqual([]);
    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({ env: {} });
    await expect(registry.remove(created.id)).resolves.toBe(true);
    await expect(registry.list()).resolves.toEqual([]);
  });
  it("preserves harness credentials when removal cannot be persisted", async () => {
    const registry = new HarnessRegistry({
      configDir: await createConfigDirectory(),
      secretStore: createSecretStore(),
    });
    const created = await registry.create({
      label: "Local ACP",
      command: "agent",
      args: [],
      cwd: null,
      enabled: true,
      env: { API_TOKEN: "keep-this-secret" },
    });
    Object.defineProperty(registry, "save", {
      value: async () => {
        throw new Error("settings write failed");
      },
    });

    await expect(registry.remove(created.id)).rejects.toThrow("settings write failed");
    await expect(registry.list()).resolves.toMatchObject([{ id: created.id }]);
    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({
      env: { API_TOKEN: "keep-this-secret" },
    });
  });

  it("keeps a harness and its secret metadata when secret cleanup fails", async () => {
    const configDir = await createConfigDirectory();
    let deleteAttempts = 0;
    let failedDelete = false;
    const values = new Map<string, string>();
    const store: HarnessSecretStore = {
      async set(id, name, value) {
        values.set(`${id}\0${name}`, value);
        return "system";
      },
      async get(id, name) {
        return values.get(`${id}\0${name}`) ?? null;
      },
      async has(id, name) {
        return values.has(`${id}\0${name}`);
      },
      async delete(id, name) {
        deleteAttempts += 1;
        if (deleteAttempts === 2 && !failedDelete) {
          failedDelete = true;
          throw new Error("keyring unavailable");
        }
        values.delete(`${id}\0${name}`);
      },
    };
    const registry = new HarnessRegistry({ configDir, secretStore: store });
    const created = await registry.create({
      label: "Local ACP",
      command: "agent",
      args: [],
      cwd: null,
      enabled: true,
      env: { API_TOKEN: "secret-value", CLIENT_SECRET: "second-secret" },
    });

    await expect(registry.remove(created.id)).rejects.toThrow("keyring unavailable");
    await expect(registry.list()).resolves.toMatchObject([{ id: created.id }]);
    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({
      env: { API_TOKEN: "secret-value", CLIENT_SECRET: "second-secret" },
    });

    await expect(registry.remove(created.id)).resolves.toBe(true);
    await expect(registry.list()).resolves.toEqual([]);
    expect(deleteAttempts).toBe(4);
  });
  it("persists harness rollback and reports cleanup and restore failures", async () => {
    const configDir = await createConfigDirectory();
    const values = new Map<string, string>();
    const restoreAttempts: string[] = [];
    let deleteAttempts = 0;
    const cleanupError = new Error("later secret cleanup failed");
    const restoreError = new Error("keyring restore failed");
    const store: HarnessSecretStore = {
      async set(id, name, value) {
        values.set(`${id}\0${name}`, value);
        return "system";
      },
      async get(id, name) {
        return values.get(`${id}\0${name}`) ?? null;
      },
      async has(id, name) {
        return values.has(`${id}\0${name}`);
      },
      async delete(id, name) {
        deleteAttempts += 1;
        if (deleteAttempts === 2) throw cleanupError;
        values.delete(`${id}\0${name}`);
      },
      async restore(id, name, value) {
        restoreAttempts.push(name);
        if (name === "API_TOKEN") throw restoreError;
        values.set(`${id}\0${name}`, value);
      },
    };
    const registry = new HarnessRegistry({ configDir, secretStore: store });
    const created = await registry.create({
      label: "Local ACP",
      command: "agent",
      args: [],
      cwd: null,
      enabled: true,
      env: { API_TOKEN: "first-secret", CLIENT_SECRET: "second-secret" },
    });

    const removal = registry.remove(created.id);
    await expect(removal).rejects.toMatchObject({
      errors: [cleanupError, restoreError],
      cause: cleanupError,
    });
    expect(restoreAttempts).toEqual(["API_TOKEN", "CLIENT_SECRET"]);
    await expect(registry.list()).resolves.toMatchObject([{ id: created.id }]);
    const persistedConfig = JSON.parse(
      await readFile(path.join(configDir, "harnesses.json"), "utf8"),
    );
    expect(persistedConfig.harnesses).toMatchObject([{ id: created.id }]);
  });
  it("preserves existing secrets when updating a harness cannot be persisted", async () => {
    const registry = new HarnessRegistry({
      configDir: await createConfigDirectory(),
      secretStore: createSecretStore(),
    });
    const created = await registry.create({
      label: "Local ACP",
      command: "agent",
      args: [],
      cwd: null,
      enabled: true,
      env: { API_TOKEN: "original-secret" },
    });
    Object.defineProperty(registry, "save", {
      value: async () => {
        throw new Error("settings write failed");
      },
    });

    await expect(
      registry.update(created.id, {
        label: "Updated ACP",
        command: "agent",
        args: [],
        cwd: null,
        enabled: true,
        env: { API_TOKEN: "replacement-secret" },
      }),
    ).rejects.toThrow("settings write failed");

    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({
      env: { API_TOKEN: "original-secret" },
    });
  });

  it("restores a removed secret and harness settings when secret cleanup fails", async () => {
    const configDir = await createConfigDirectory();
    const values = new Map<string, string>();
    let failDelete = false;
    const keyFor = (id: string, name: string) => `${id}\0${name}`;
    const secretStore: HarnessSecretStore = {
      async set(id, name, value) {
        values.set(keyFor(id, name), value);
        return "system";
      },
      async get(id, name) {
        return values.get(keyFor(id, name)) ?? null;
      },
      async has(id, name) {
        return values.has(keyFor(id, name));
      },
      async delete(id, name) {
        if (failDelete) throw new Error("keyring unavailable");
        values.delete(keyFor(id, name));
      },
    };
    const registry = new HarnessRegistry({ configDir, secretStore });
    const created = await registry.create({
      label: "Local ACP",
      command: "agent",
      args: [],
      cwd: null,
      enabled: true,
      env: { API_TOKEN: "original-secret" },
    });
    failDelete = true;

    await expect(
      registry.update(created.id, {
        label: "Local ACP",
        command: "agent",
        args: [],
        cwd: null,
        enabled: true,
        env: {},
      }),
    ).rejects.toThrow("keyring unavailable");

    await expect(registry.list()).resolves.toMatchObject([
      {
        id: created.id,
        env: [{ name: "API_TOKEN", configured: true, storage: "system" }],
      },
    ]);
    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({
      env: { API_TOKEN: "original-secret" },
    });
    const persistedConfig = JSON.parse(
      await readFile(path.join(configDir, "harnesses.json"), "utf8"),
    );
    expect(persistedConfig.harnesses).toMatchObject([{ secrets: { API_TOKEN: "system" } }]);
  });

  it("rolls back removed system secrets when the keyring is unavailable", async () => {
    const configDir = await createConfigDirectory();
    const values = new Map<string, string>();
    const deleteAttempts: string[] = [];
    let keyringAvailable = true;
    const keyFor = (id: string, name: string) => `${id}\0${name}`;
    const secretStore: HarnessSecretStore = {
      async set(id, name, value) {
        values.set(keyFor(id, name), value);
        return "system";
      },
      async get(id, name) {
        if (!keyringAvailable) throw new HarnessSecretUnavailableError();
        return values.get(keyFor(id, name)) ?? null;
      },
      async has(id, name) {
        return values.has(keyFor(id, name));
      },
      async delete(id, name) {
        deleteAttempts.push(name);
        if (!keyringAvailable) throw new HarnessSecretUnavailableError();
        values.delete(keyFor(id, name));
      },
    };
    const registry = new HarnessRegistry({ configDir, secretStore });
    const created = await registry.create({
      label: "Local ACP",
      command: "agent",
      args: [],
      cwd: null,
      enabled: true,
      env: { API_TOKEN: "original-secret" },
    });
    keyringAvailable = false;

    await expect(
      registry.update(created.id, {
        label: "Local ACP",
        command: "agent",
        args: [],
        cwd: null,
        enabled: true,
        env: {},
      }),
    ).rejects.toBeInstanceOf(HarnessSecretUnavailableError);

    expect(deleteAttempts).toEqual(["API_TOKEN"]);
    await expect(registry.list()).resolves.toMatchObject([
      {
        id: created.id,
        env: [{ name: "API_TOKEN", configured: true, storage: "system" }],
      },
    ]);
    keyringAvailable = true;
    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({
      env: { API_TOKEN: "original-secret" },
    });
  });
  it("continues rolling back later secrets when one secret restore fails", async () => {
    const values = new Map<string, string>();
    const restoreAttempts: string[] = [];
    let failFirstRestore = false;
    const keyFor = (id: string, name: string) => `${id}\0${name}`;
    const secretStore: HarnessSecretStore = {
      async set(id, name, value) {
        values.set(keyFor(id, name), value);
        return "session";
      },
      async get(id, name) {
        return values.get(keyFor(id, name)) ?? null;
      },
      async has(id, name) {
        return values.has(keyFor(id, name));
      },
      async delete(id, name) {
        values.delete(keyFor(id, name));
      },
      async restore(id, name, value) {
        restoreAttempts.push(name);
        if (failFirstRestore && name === "FIRST_TOKEN") {
          throw new Error("first secret restore failed");
        }
        values.set(keyFor(id, name), value);
      },
    };
    const registry = new HarnessRegistry({
      configDir: await createConfigDirectory(),
      secretStore,
    });
    const created = await registry.create({
      label: "Local ACP",
      command: "agent",
      args: [],
      cwd: null,
      enabled: true,
      env: { FIRST_TOKEN: "first-original", SECOND_TOKEN: "second-original" },
    });
    failFirstRestore = true;
    Object.defineProperty(registry, "save", {
      value: async () => {
        throw new Error("settings write failed");
      },
    });

    await expect(
      registry.update(created.id, {
        label: "Updated ACP",
        command: "agent",
        args: [],
        cwd: null,
        enabled: true,
        env: { FIRST_TOKEN: "first-replacement", SECOND_TOKEN: "second-replacement" },
      }),
    ).rejects.toMatchObject({
      name: "AggregateError",
      errors: expect.arrayContaining([
        expect.objectContaining({ message: "settings write failed" }),
        expect.objectContaining({ message: "first secret restore failed" }),
      ]),
    });

    expect(restoreAttempts).toEqual(["FIRST_TOKEN", "SECOND_TOKEN"]);
    await expect(registry.list()).resolves.toMatchObject([{ label: "Local ACP" }]);
    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({
      env: { SECOND_TOKEN: "second-original" },
    });
  });
  it("attempts every secret deletion after harness creation save failure", async () => {
    const configDir = await createConfigDirectory();
    const values = new Map<string, string>();
    const deleteAttempts: string[] = [];
    const keyFor = (id: string, name: string) => `${id}\0${name}`;
    const saveError = new Error("settings write failed");
    const cleanupError = new Error("first secret cleanup failed");
    const secretStore: HarnessSecretStore = {
      async set(id, name, value) {
        values.set(keyFor(id, name), value);
        return "session";
      },
      async get(id, name) {
        return values.get(keyFor(id, name)) ?? null;
      },
      async has(id, name) {
        return values.has(keyFor(id, name));
      },
      async delete(id, name) {
        deleteAttempts.push(name);
        if (name === "API_TOKEN") throw cleanupError;
        values.delete(keyFor(id, name));
      },
    };
    const registry = new HarnessRegistry({ configDir, secretStore });
    Object.defineProperty(registry, "save", {
      value: async () => {
        throw saveError;
      },
    });

    await expect(
      registry.create({
        label: "Local ACP",
        command: "agent",
        args: [],
        cwd: null,
        enabled: true,
        env: { API_TOKEN: "first-secret", CLIENT_SECRET: "second-secret" },
      }),
    ).rejects.toMatchObject({
      name: "AggregateError",
      cause: saveError,
      errors: expect.arrayContaining([saveError, cleanupError]),
    });

    expect(deleteAttempts).toEqual(["API_TOKEN", "CLIENT_SECRET"]);
    expect([...values.values()]).toEqual(["first-secret"]);
    await expect(registry.list()).resolves.toEqual([]);
  });
  it("allows replacing a system secret when the old keyring value is unavailable", async () => {
    let updated = false;
    const values = new Map<string, string>();
    const keyFor = (id: string, name: string, storage: string) => `${id}\0${name}\0${storage}`;
    const store: HarnessSecretStore = {
      async set(id, name, value) {
        const storage = updated ? "session" : "system";
        values.set(keyFor(id, name, storage), value);
        return storage;
      },
      async get(id, name, storage) {
        if (storage === "system") throw new HarnessSecretUnavailableError();
        return values.get(keyFor(id, name, storage)) ?? null;
      },
      async has(id, name, storage) {
        return values.has(keyFor(id, name, storage));
      },
      async delete(id, name, storage) {
        if (storage === "system") throw new HarnessSecretUnavailableError();
        values.delete(keyFor(id, name, storage));
      },
    };
    const registry = new HarnessRegistry({
      configDir: await createConfigDirectory(),
      secretStore: store,
    });
    const created = await registry.create({
      label: "Local ACP",
      command: "agent",
      args: [],
      cwd: null,
      enabled: true,
      env: { API_TOKEN: "old-secret" },
    });
    updated = true;

    const result = await registry.update(created.id, {
      label: "Updated ACP",
      command: "agent",
      args: [],
      cwd: null,
      enabled: true,
      env: { API_TOKEN: "replacement-secret" },
    });

    expect(result.env).toEqual([{ name: "API_TOKEN", configured: true, storage: "session" }]);
    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({
      env: { API_TOKEN: "replacement-secret" },
    });
  });
  it("restores a session secret in session storage after an update save failure", async () => {
    let keyringAvailable = false;
    let systemSecret: string | null = null;
    const secretStore = new OsKeyringSecretStore(async () => {
      if (!keyringAvailable) throw new Error("keyring unavailable");
      return {
        async setPassword(value) {
          systemSecret = value;
        },
        async getPassword() {
          return systemSecret;
        },
        async deletePassword() {
          systemSecret = null;
          return true;
        },
      };
    });
    const registry = new HarnessRegistry({
      configDir: await createConfigDirectory(),
      secretStore,
    });
    const created = await registry.create({
      label: "Local ACP",
      command: "agent",
      args: [],
      cwd: null,
      enabled: true,
      env: { API_TOKEN: "original-session-secret" },
    });
    keyringAvailable = true;
    Object.defineProperty(registry, "save", {
      value: async () => {
        throw new Error("settings write failed");
      },
    });

    await expect(
      registry.update(created.id, {
        label: "Updated ACP",
        command: "agent",
        args: [],
        cwd: null,
        enabled: true,
        env: { API_TOKEN: "replacement-secret" },
      }),
    ).rejects.toThrow("settings write failed");

    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({
      env: { API_TOKEN: "original-session-secret" },
    });
    expect(systemSecret).toBeNull();
  });
  it("removes a session replacement when an unavailable system secret cannot be persisted", async () => {
    let updated = false;
    const values = new Map<string, string>();
    const keyFor = (id: string, name: string, storage: string) => `${id}\0${name}\0${storage}`;
    const store: HarnessSecretStore = {
      async set(id, name, value) {
        const storage = updated ? "session" : "system";
        values.set(keyFor(id, name, storage), value);
        return storage;
      },
      async get(_id, _name, storage) {
        if (storage === "system") throw new HarnessSecretUnavailableError();
        return null;
      },
      async has(id, name, storage) {
        return values.has(keyFor(id, name, storage));
      },
      async delete(id, name, storage) {
        values.delete(keyFor(id, name, storage));
      },
    };
    const registry = new HarnessRegistry({
      configDir: await createConfigDirectory(),
      secretStore: store,
    });
    const created = await registry.create({
      label: "Local ACP",
      command: "agent",
      args: [],
      cwd: null,
      enabled: true,
      env: { API_TOKEN: "old-secret" },
    });
    updated = true;
    Object.defineProperty(registry, "save", {
      value: async () => {
        throw new Error("settings write failed");
      },
    });

    await expect(
      registry.update(created.id, {
        label: "Updated ACP",
        command: "agent",
        args: [],
        cwd: null,
        enabled: true,
        env: { API_TOKEN: "replacement-secret" },
      }),
    ).rejects.toThrow("settings write failed");

    expect(await store.has(created.id, "API_TOKEN", "session")).toBe(false);
  });

  it("toggles enabled state without changing command or saved secrets", async () => {
    const secret = "toggle-must-not-clear-secrets";
    const registry = new HarnessRegistry({
      configDir: await createConfigDirectory(),
      secretStore: createSecretStore(),
    });
    const created = await registry.create({
      label: "Toggle ACP",
      command: "agent",
      args: ["--stdio"],
      cwd: null,
      enabled: false,
      env: { API_TOKEN: secret },
    });

    const enabled = await registry.setEnabled(created.id, true);
    expect(enabled.enabled).toBe(true);
    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({
      command: "agent",
      args: ["--stdio"],
      enabled: true,
      env: { API_TOKEN: secret },
    });

    const disabled = await registry.setEnabled(created.id, false);
    expect(disabled.enabled).toBe(false);
    await expect(registry.getRuntimeConfig(created.id)).resolves.toMatchObject({
      enabled: false,
      env: { API_TOKEN: secret },
    });
  });

  it("rejects unsafe working directories and environment variable names", async () => {
    const registry = new HarnessRegistry({
      configDir: await createConfigDirectory(),
      secretStore: createSecretStore(),
    });
    const base = { label: "Agent", command: "agent", env: {} };

    await expect(registry.create({ ...base, cwd: "../outside" })).rejects.toBeInstanceOf(
      HarnessValidationError,
    );
    await expect(registry.create({ ...base, env: { "API TOKEN": "x" } })).rejects.toBeInstanceOf(
      HarnessValidationError,
    );
    await expect(
      registry.create({ ...base, env: { API_TOKEN: "x", api_token: "y" } }),
    ).rejects.toBeInstanceOf(HarnessValidationError);
    await expect(registry.create({ ...base, env: { API_TOKEN: "x\0y" } })).rejects.toBeInstanceOf(
      HarnessValidationError,
    );
  });
});
