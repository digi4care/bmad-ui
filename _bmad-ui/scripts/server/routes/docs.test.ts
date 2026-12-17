import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vite-plus/test";
import { handleDocsRoutes } from "./docs.js";

type ListedDoc = { id: string; path: string };
type DocsListPayload = { docs: ListedDoc[] };
type DocDetailPayload = { doc: { path: string }; content: string };

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

function findMarkdownPaths(directory: string, relativeDirectory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolutePath = path.join(directory, entry.name);
    const relativePath = path.posix.join(relativeDirectory, entry.name);

    if (entry.isDirectory()) return findMarkdownPaths(absolutePath, relativePath);
    return entry.isFile() && entry.name.endsWith(".md") ? [relativePath] : [];
  });
}

const existingDocsPaths = findMarkdownPaths(path.join(repositoryRoot, "docs"), "docs");

async function getDocsApiResponse(
  pathname: string,
): Promise<{ statusCode: number; payload: unknown }> {
  let statusCode = 0;
  let body = "";
  const response = {
    writeHead(code: number) {
      statusCode = code;
      return this;
    },
    end(content?: string) {
      body = content ?? "";
      return this;
    },
  } as unknown as ServerResponse;

  const handled = await handleDocsRoutes(
    new URL(pathname, "http://localhost"),
    { method: "GET" } as IncomingMessage,
    response,
  );

  expect(handled).toBe(true);
  return { statusCode, payload: JSON.parse(body) as unknown };
}

describe("docs API catalog", () => {
  it("lists and retrieves root guides without dropping docs/ entries", async () => {
    const listing = await getDocsApiResponse("/api/docs");
    expect(listing.statusCode).toBe(200);

    const docs = (listing.payload as DocsListPayload).docs;
    const docsByPath = new Map(docs.map((doc) => [doc.path, doc]));
    const requiredPaths = ["DEVELOPMENT.md", "DEPLOYMENT.md", ...existingDocsPaths];

    for (const docPath of requiredPaths) {
      expect(docsByPath.has(docPath), `Expected /api/docs to list ${docPath}`).toBe(true);
    }

    for (const docPath of ["DEVELOPMENT.md", "DEPLOYMENT.md", "docs/index.md"]) {
      const listedDoc = docsByPath.get(docPath);
      expect(listedDoc, `Expected ${docPath} to have a catalog entry`).toBeDefined();

      const detail = await getDocsApiResponse(
        `/api/docs/${encodeURIComponent(listedDoc?.id ?? "")}`,
      );
      expect(detail.statusCode, `Expected ${docPath} to be retrievable`).toBe(200);
      const payload = detail.payload as DocDetailPayload;
      expect(payload.doc.path).toBe(docPath);
      expect(payload.content.trim()).not.toBe("");
    }
  });
});
