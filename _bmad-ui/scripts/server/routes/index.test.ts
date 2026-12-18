import type { IncomingMessage, ServerResponse } from "node:http";
import type { ViteDevServer } from "vite";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("./harnesses.ts", () => ({
  handleHarnessRoutes: vi.fn(async () => {
    throw new Error("private middleware route exception details");
  }),
}));

import { attachApi } from "./index.ts";

type ApiMiddleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;

describe("API middleware error fallback", () => {
  it("does not return caught exception details verbatim", async () => {
    const middlewareHandlers: ApiMiddleware[] = [];
    const server = {
      middlewares: {
        use(handler: ApiMiddleware) {
          middlewareHandlers.push(handler);
        },
      },
    } as unknown as ViteDevServer;
    attachApi(server);
    const middleware = middlewareHandlers[0];
    if (!middleware) throw new Error("API middleware was not registered");
    let statusCode = 0;
    const responseEnded = Promise.withResolvers<string>();
    const response = {
      headersSent: false,
      writeHead(status: number) {
        statusCode = status;
        response.headersSent = true;
        return response;
      },
      end(body = "") {
        responseEnded.resolve(body);
      },
    } as unknown as ServerResponse;

    middleware({ url: "/api/test" } as IncomingMessage, response, () => {});
    const body = JSON.parse(await responseEnded.promise) as unknown;

    expect(statusCode).toBe(500);
    expect(body).toEqual({ error: expect.any(String) });
    if (!body || typeof body !== "object" || !("error" in body) || typeof body.error !== "string") {
      throw new Error("Expected a JSON error response");
    }
    expect(body.error).toBe("Internal server error.");
    expect(body.error).not.toContain("private middleware route exception details");
  });
});
