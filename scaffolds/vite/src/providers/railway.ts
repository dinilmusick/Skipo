import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fetch } from "../app.js";

const root = process.cwd();
const clientDir = resolve(root, "dist/client");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

const assets = {
  async fetch(request: Request): Promise<Response> {
    const pathname = decodeURIComponent(new URL(request.url).pathname);
    const requested = resolve(clientDir, `.${pathname}`);
    if (requested !== clientDir && !requested.startsWith(clientDir + sep)) {
      return new Response("Not Found", { status: 404 });
    }
    try {
      const body = await readFile(requested);
      return new Response(body, {
        headers: { "content-type": MIME_TYPES[extname(requested)] || "application/octet-stream" },
      });
    } catch {
      return new Response("Not Found", { status: 404 });
    }
  },
};

const port = Number(process.env.PORT || 3000);
const hostname = "0.0.0.0";

const serveFn = (globalThis as any).Bun?.serve;
if (typeof serveFn !== "function") {
  throw new Error("Railway adapter requires the Bun runtime (Bun.serve unavailable).");
}

const server = serveFn({
  port,
  hostname,
  async fetch(request: Request) {
    try {
      return await fetch(request, { ...process.env, ASSETS: assets });
    } catch (error) {
      console.error("[skipo:railway] Unhandled request error:", error);
      return Response.json(
        {
          error: "Internal Server Error",
          message: error instanceof Error ? error.message : "Unknown error",
        },
        { status: 500 },
      );
    }
  },
});

console.log(`[skipo:railway] Listening on http://${hostname}:${server.port}`);

const shutdown = (signal: string) => {
  console.log(`[skipo:railway] Received ${signal}, shutting down gracefully...`);
  try {
    server.stop(true);
  } finally {
    process.exit(0);
  }
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
