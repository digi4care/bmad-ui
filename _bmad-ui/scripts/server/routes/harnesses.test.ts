import { once } from "node:events";
import { type AddressInfo, createServer } from "node:http";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { setActiveProjectRoot } from "../project-context.ts";
import { handleApiRequest } from "./index.ts";

let server: ReturnType<typeof createServer> | null = null;

afterEach(async () => {
  setActiveProjectRoot(null);
  if (server) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = null;
  }
});

describe("harness settings API", () => {
  it("loads the global registry without requiring an active project", async () => {
    setActiveProjectRoot(null);
    const harnessRegistry = { list: async () => [] };
    server = createServer((req, res) => {
      const address = server?.address() as AddressInfo;
      const requestUrl = new URL(req.url ?? "/", `http://127.0.0.1:${address.port}`);
      void handleApiRequest(requestUrl, req, res, { harnessRegistry } as never);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/harnesses`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ harnesses: [] });
  });
  it("creates a harness without returning environment secret values", async () => {
    const secret = "test-harness-secret-not-returned";
    const input = {
      label: "Local ACP",
      command: "agent",
      args: ["--stdio"],
      cwd: null,
      enabled: true,
      env: { API_TOKEN: secret },
    };
    let receivedInput: unknown;
    const harnessRegistry = {
      list: async () => [],
      create: async (payload: unknown) => {
        receivedInput = payload;
        return {
          id: "harness-1",
          label: "Local ACP",
          command: "agent",
          args: ["--stdio"],
          cwd: null,
          enabled: true,
          env: [{ name: "API_TOKEN", configured: true, storage: "system" }],
        };
      },
    };
    server = createServer((req, res) => {
      const address = server?.address() as AddressInfo;
      const requestUrl = new URL(req.url ?? "/", `http://127.0.0.1:${address.port}`);
      void handleApiRequest(requestUrl, req, res, { harnessRegistry } as never);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/harnesses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    const payload = (await response.json()) as { harness?: unknown };

    expect(response.status).toBe(201);
    expect(receivedInput).toEqual(input);
    expect(payload).toEqual({
      harness: {
        id: "harness-1",
        label: "Local ACP",
        command: "agent",
        args: ["--stdio"],
        cwd: null,
        enabled: true,
        env: [{ name: "API_TOKEN", configured: true, storage: "system" }],
      },
    });
    expect(JSON.stringify(payload)).not.toContain(secret);
  });

  it("updates and deletes a registered harness", async () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const input = {
      label: "Updated ACP",
      command: "agent",
      args: ["--stdio"],
      cwd: null,
      enabled: false,
      env: {},
    };
    let updatedInput: unknown;
    let removedId: string | null = null;
    const harnessRegistry = {
      update: async (harnessId: string, payload: unknown) => {
        updatedInput = payload;
        return { id: harnessId, ...input };
      },
      remove: async (harnessId: string) => {
        removedId = harnessId;
        return true;
      },
    };
    server = createServer((req, res) => {
      const address = server?.address() as AddressInfo;
      const requestUrl = new URL(req.url ?? "/", `http://127.0.0.1:${address.port}`);
      void handleApiRequest(requestUrl, req, res, { harnessRegistry } as never);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    const address = server.address() as AddressInfo;
    const updateResponse = await fetch(`http://127.0.0.1:${address.port}/api/harnesses/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    const deleteResponse = await fetch(`http://127.0.0.1:${address.port}/api/harnesses/${id}`, {
      method: "DELETE",
    });

    expect(updateResponse.status).toBe(200);
    expect(updatedInput).toEqual(input);
    expect(deleteResponse.status).toBe(200);
    await expect(deleteResponse.json()).resolves.toEqual({ deleted: true });
    expect(removedId).toBe(id);
  });

  it("patches only the enabled state of a harness", async () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const harness = {
      id,
      label: "Toggle ACP",
      command: "agent",
      args: ["--stdio"],
      cwd: null,
      enabled: false,
      env: [{ name: "API_TOKEN", configured: true, storage: "system" }],
    };
    let updated: { id: string; enabled: boolean } | null = null;
    const harnessRegistry = {
      setEnabled: async (harnessId: string, enabled: boolean) => {
        updated = { id: harnessId, enabled };
        return { ...harness, id: harnessId, enabled };
      },
    };
    server = createServer((req, res) => {
      const address = server?.address() as AddressInfo;
      const requestUrl = new URL(req.url ?? "/", `http://127.0.0.1:${address.port}`);
      void handleApiRequest(requestUrl, req, res, { harnessRegistry } as never);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/harnesses/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });

    expect(response.status).toBe(200);
    expect(updated).toEqual({ id, enabled: true });
    await expect(response.json()).resolves.toMatchObject({
      harness: { id, enabled: true, env: [{ name: "API_TOKEN", configured: true }] },
    });
  });

  it("checks ACP initialize using the active project and keeps the response safe", async () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const runtimeConfig = {
      id,
      label: "Local ACP",
      command: "agent",
      args: ["--stdio"],
      cwd: null,
      enabled: true,
      env: { API_TOKEN: "server-side-value" },
    };
    let checked: unknown[] = [];
    setActiveProjectRoot(process.cwd());
    const harnessRegistry = {
      getRuntimeConfig: async () => runtimeConfig,
    };
    const harnessConnectionCheck = async (config: unknown, projectRoot: string) => {
      checked = [config, projectRoot];
      return { ok: true, protocolVersion: 1, durationMs: 4 };
    };
    server = createServer((req, res) => {
      const address = server?.address() as AddressInfo;
      const requestUrl = new URL(req.url ?? "/", `http://127.0.0.1:${address.port}`);
      void handleApiRequest(requestUrl, req, res, {
        harnessRegistry,
        harnessConnectionCheck,
      } as never);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/harnesses/${id}/check`, {
      method: "POST",
    });
    const payload = await response.text();

    expect(response.status).toBe(200);
    expect(checked).toEqual([runtimeConfig, process.cwd()]);
    expect(payload).not.toContain("server-side-value");
    expect(JSON.parse(payload)).toEqual({
      check: { ok: true, protocolVersion: 1, durationMs: 4 },
    });
  });
});
