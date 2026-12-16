import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { acpSessionManager } from "../acp-session-manager.ts";
import { getActiveProjectRoot, setActiveProjectRoot } from "../project-context.ts";
import { createProjectRegistry } from "../project-registry.ts";
import { runningSessionProcesses } from "../runtime/index.ts";
import { fakeAcpAgentScript } from "../runtime/acp-test-agent.ts";
import type { HarnessRuntimeConfig } from "../harness-registry.ts";
import { ServiceSecurity } from "../service-security.ts";
import { handleApiRequest } from "./index.ts";
import type { HarnessRegistryPort } from "./harnesses.ts";

vi.mock("../acp-session-manager.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../acp-session-manager.ts")>();
  return { ...actual, acpSessionManager: new actual.AcpSessionManager() };
});

const temporaryRoots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await acpSessionManager.shutdown();
  await Promise.all(
    servers.splice(0).map(async (server) => {
      if (!server.listening) return;
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      server.close((error) => (error ? reject(error) : resolve()));
      await promise;
    }),
  );
  setActiveProjectRoot(null);
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("project API", () => {
  it("opens any directory without project-local app data and prevents switching during a live session", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-project-api-"));
    temporaryRoots.push(root);
    const alpha = path.join(root, "alpha");
    const beta = path.join(root, "beta");
    const dataDir = path.join(root, "user-data");
    await Promise.all([mkdir(alpha), mkdir(beta)]);
    await Promise.all([
      mkdir(path.join(alpha, "_bmad-output", "implementation-artifacts"), { recursive: true }),
      mkdir(path.join(beta, "_bmad-output", "implementation-artifacts"), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(
        path.join(alpha, "_bmad-output", "implementation-artifacts", "sprint-status.yaml"),
        "epic-1: in-progress\n1-1-alpha-story: done\n",
      ),
      writeFile(
        path.join(beta, "_bmad-output", "implementation-artifacts", "sprint-status.yaml"),
        "epic-2: in-progress\n2-1-beta-story: backlog\n",
      ),
    ]);

    const registry = createProjectRegistry({ dataDir });
    let security: ServiceSecurity;
    const server = createServer((req, res) => {
      const requestUrl = new URL(
        req.url ?? "/",
        `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      );
      void handleApiRequest(requestUrl, req, res, { security, projectRegistry: registry }).catch(
        (error) => {
          if (res.headersSent) return;
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal server error" }));
        },
      );
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    const { port } = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${port}`;
    security = new ServiceSecurity({ origin, maxSessions: 1 });
    const cookieAndTokenResponse = await fetch(`${origin}/api/browser-session`, {
      headers: { Origin: origin },
    });
    const cookie = cookieAndTokenResponse.headers.get("set-cookie")?.split(";", 1)[0];
    const { csrfToken } = (await cookieAndTokenResponse.json()) as { csrfToken: string };
    expect(cookie).toBeTruthy();

    const reusedResponse = await fetch(`${origin}/api/browser-session`, {
      headers: { Cookie: cookie ?? "", Origin: origin },
    });
    expect(reusedResponse.status).toBe(200);
    expect(reusedResponse.headers.get("set-cookie")).toBe(
      cookieAndTokenResponse.headers.get("set-cookie"),
    );
    expect(await reusedResponse.json()).toEqual({ csrfToken });

    const fullResponse = await fetch(`${origin}/api/browser-session`, {
      headers: { Origin: origin },
    });
    expect(fullResponse.status).toBe(503);
    expect(await fullResponse.json()).toMatchObject({ error: expect.stringMatching(/capacity/i) });

    const crossSiteResponse = await fetch(`${origin}/api/browser-session`, {
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(crossSiteResponse.status).toBe(403);

    const mutation = async (endpoint: string, payload: unknown) =>
      fetch(`${origin}${endpoint}`, {
        method: "POST",
        headers: {
          Origin: origin,
          Cookie: cookie ?? "",
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify(payload),
      });

    try {
      const unselectedResponse = await fetch(`${origin}/api/overview`, {
        headers: { Origin: origin },
      });
      expect(unselectedResponse.status).toBe(409);

      const openResponse = await mutation("/api/projects/open", { path: alpha });
      expect(openResponse.status).toBe(200);
      expect(getActiveProjectRoot()).toBe(alpha);
      const alphaResponse = await fetch(`${origin}/api/overview`, { headers: { Origin: origin } });
      const alphaOverview = (await alphaResponse.json()) as {
        sprintOverview: { stories: Array<{ id: string }> };
      };
      expect(alphaResponse.status).toBe(200);
      expect(alphaOverview.sprintOverview.stories.map((story) => story.id)).toEqual([
        "1-1-alpha-story",
      ]);

      await expect(stat(path.join(alpha, "_bmad-ui"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(path.join(dataDir, "project-registry.json"))).resolves.toMatchObject({
        isFile: expect.any(Function),
      });

      const sessionId = "project-api-test-live-session";
      runningSessionProcesses.set(sessionId, { exitCode: null, signalCode: null } as ChildProcess);
      try {
        const blockedResponse = await mutation("/api/projects/open", { path: beta });
        expect(blockedResponse.status).toBe(409);
        expect(getActiveProjectRoot()).toBe(alpha);
      } finally {
        runningSessionProcesses.delete(sessionId);
      }

      const switchResponse = await mutation("/api/projects/open", { path: beta });
      expect(switchResponse.status).toBe(200);
      expect(getActiveProjectRoot()).toBe(beta);
      await expect(stat(path.join(beta, "_bmad-ui"))).rejects.toMatchObject({ code: "ENOENT" });
      const betaResponse = await fetch(`${origin}/api/overview`, { headers: { Origin: origin } });
      const betaOverview = (await betaResponse.json()) as {
        sprintOverview: { stories: Array<{ id: string }> };
      };
      expect(betaResponse.status).toBe(200);
      expect(betaOverview.sprintOverview.stories.map((story) => story.id)).toEqual([
        "2-1-beta-story",
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("isolates ACP sessions to their project across active and terminal project switches", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bmad-ui-acp-project-api-"));
    temporaryRoots.push(root);
    const alpha = path.join(root, "alpha");
    const beta = path.join(root, "beta");
    const dataDir = path.join(root, "user-data");
    const capturePath = path.join(root, "agent-request.json");
    await Promise.all([mkdir(alpha), mkdir(beta)]);

    const registry = createProjectRegistry({ dataDir });
    const harness: HarnessRuntimeConfig = {
      id: "9f2ac33d-5e1b-4b24-8e99-52ae06a5d170",
      label: "Test ACP",
      command: process.execPath,
      args: ["--input-type=module", "-e", fakeAcpAgentScript(capturePath, "stream")],
      cwd: null,
      enabled: true,
      env: {},
    };
    const harnessRegistry: HarnessRegistryPort = {
      list: async () => [harness],
      create: async (input) => input,
      update: async (_id, input) => input,
      setEnabled: async (_id, enabled) => ({ ...harness, enabled }),
      remove: async () => true,
      getRuntimeConfig: async (id: string) => {
        if (id !== harness.id) throw new Error("Harness not found");
        return harness;
      },
    };

    let security: ServiceSecurity | undefined;
    const server = createServer((req, res) => {
      const requestUrl = new URL(
        req.url ?? "/",
        `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      );
      void handleApiRequest(requestUrl, req, res, {
        security,
        projectRegistry: registry,
        harnessRegistry,
      }).catch(() => {
        if (res.headersSent) return;
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Internal server error" }));
      });
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${port}`;
    security = new ServiceSecurity({ origin, maxSessions: 1 });
    const browserSession = await fetch(`${origin}/api/browser-session`, {
      headers: { Origin: origin },
    });
    const cookie = browserSession.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
    const { csrfToken } = (await browserSession.json()) as { csrfToken: string };
    const mutation = (endpoint: string, payload: unknown) =>
      fetch(`${origin}${endpoint}`, {
        method: "POST",
        headers: {
          Origin: origin,
          Cookie: cookie,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify(payload),
      });

    try {
      const opened = await mutation("/api/projects/open", { path: alpha });
      expect(opened.status).toBe(200);
      expect(getActiveProjectRoot()).toBe(alpha);

      const started = await mutation("/api/acp/sessions", { harnessId: harness.id });
      expect(started.status).toBe(201);
      const { sessionId } = (await started.json()) as { sessionId: string };
      const activeChild = acpSessionManager.processChildren()[0];
      expect(activeChild).toBeDefined();

      const activeSwitch = await mutation("/api/projects/open", { path: beta });
      expect(activeSwitch.status).toBe(409);
      expect(getActiveProjectRoot()).toBe(alpha);

      const terminateSession = async () => {
        const child = acpSessionManager
          .processChildren()
          .find((candidate) => candidate.pid === activeChild?.pid);
        if (!child) return;
        const exited = once(child, "exit");
        child.kill("SIGTERM");
        await exited;
      };
      await terminateSession();
      expect(acpSessionManager.get(sessionId)?.status).not.toBe("active");

      const terminalSwitch = await mutation("/api/projects/open", { path: beta });
      expect(terminalSwitch.status).toBe(200);
      expect(getActiveProjectRoot()).toBe(beta);
      const betaSessions = await fetch(`${origin}/api/acp/sessions`, {
        headers: { Origin: origin },
      });
      expect(betaSessions.status).toBe(200);
      expect((await betaSessions.json()).sessions).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: sessionId })]),
      );

      const sessionPath = `/api/acp/sessions/${sessionId}`;
      const denied = await Promise.all([
        fetch(`${origin}${sessionPath}`, { headers: { Origin: origin } }),
        fetch(`${origin}${sessionPath}/events`, { headers: { Origin: origin } }),
        mutation(`${sessionPath}/prompt`, { message: "not authorized" }),
        mutation(`${sessionPath}/cancel`, {}),
      ]);
      expect(denied.map((response) => response.status)).toEqual([404, 404, 404, 404]);

      const backToAlpha = await mutation("/api/projects/open", { path: alpha });
      expect(backToAlpha.status).toBe(200);
      expect(getActiveProjectRoot()).toBe(alpha);
      const alphaSessions = await fetch(`${origin}/api/acp/sessions`, {
        headers: { Origin: origin },
      });
      expect(alphaSessions.status).toBe(200);
      expect((await alphaSessions.json()).sessions).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: sessionId })]),
      );
      const sessionDetails = await fetch(`${origin}${sessionPath}`, {
        headers: { Origin: origin },
      });
      expect(sessionDetails.status).toBe(200);
      expect((await sessionDetails.json()).session).toMatchObject({
        id: sessionId,
        projectRoot: alpha,
      });
      const sessionEvents = await fetch(`${origin}${sessionPath}/events`, {
        headers: { Origin: origin },
      });
      expect(sessionEvents.status).toBe(200);
      const eventReader = sessionEvents.body?.getReader();
      expect(eventReader).toBeDefined();
      const firstEvent = await eventReader?.read();
      await eventReader?.cancel();
      expect(new TextDecoder().decode(firstEvent?.value)).toContain("session_status");
    } finally {
      await acpSessionManager.shutdown();
    }
  });
});
