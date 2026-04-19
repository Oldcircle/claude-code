import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Hono } from "hono";
import { createApp } from "./api.js";
import { BlobStore } from "./blob-store.js";
import { createTraceCollector, TraceCollector } from "./collector.js";
import { TraceStorage } from "./storage.js";

let rootDir: string;
let storage: TraceStorage;
let blobStore: BlobStore;
let collector: TraceCollector;
let app: Hono;

beforeEach(async () => {
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "trace-api-"));
  storage = new TraceStorage({ rootDir });
  blobStore = new BlobStore(path.join(rootDir, "blobs"));
  collector = createTraceCollector({ storage, blobStore });
  app = createApp({ storage, blobStore, collector });
});

afterEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

async function fetchJson(path: string): Promise<{ status: number; body: unknown }> {
  const res = await app.fetch(new Request(`http://localhost${path}`));
  return { status: res.status, body: await res.json() };
}

async function seed(): Promise<string> {
  const handle = collector.startTrace({ userMessage: "ping" });
  collector.recordLlmInput(handle, {
    provider: "firstParty",
    model: "claude-sonnet-4-6",
    historyMessagesCount: 1,
  });
  collector.recordLlmOutput(handle, {
    provider: "firstParty",
    model: "claude-sonnet-4-6",
    assistantTexts: ["pong"],
    usage: { input: 5, output: 2 },
  });
  await collector.finalizeTrace(handle, { success: true, finalReply: "pong" });
  return handle.traceId;
}

describe("createApp", () => {
  test("/health returns ok and schemaVersion=1", async () => {
    const { status, body } = await fetchJson("/health");
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, schemaVersion: 1, activeTraces: 0 });
  });

  test("/traces is empty initially", async () => {
    const { status, body } = await fetchJson("/traces");
    expect(status).toBe(200);
    expect(body).toMatchObject({ schemaVersion: 1, items: [] });
  });

  test("/traces lists persisted traces", async () => {
    const traceId = await seed();
    const { status, body } = await fetchJson("/traces");
    expect(status).toBe(200);
    const typed = body as { items: Array<{ traceId: string }> };
    expect(typed.items.map((i) => i.traceId)).toContain(traceId);
  });

  test("/traces/:id returns full detail with steps", async () => {
    const traceId = await seed();
    const { status, body } = await fetchJson(`/traces/${traceId}`);
    expect(status).toBe(200);
    const typed = body as { traceId: string; steps: Array<{ type: string }> };
    expect(typed.traceId).toBe(traceId);
    expect(typed.steps.map((s) => s.type)).toContain("llm_output");
  });

  test("/traces/:id returns 404 for unknown id", async () => {
    const { status, body } = await fetchJson("/traces/tr_missing");
    expect(status).toBe(404);
    expect(body).toEqual({ error: "not_found" });
  });

  test("both root and /plugins/trace-viewer prefixes serve the same routes", async () => {
    const traceId = await seed();
    const root = await fetchJson("/traces");
    const pluginPrefix = await fetchJson("/plugins/trace-viewer/traces");
    expect((root.body as { items: unknown[] }).items).toHaveLength(1);
    expect((pluginPrefix.body as { items: unknown[] }).items).toHaveLength(1);

    const rootDetail = await fetchJson(`/traces/${traceId}`);
    const pluginDetail = await fetchJson(
      `/plugins/trace-viewer/traces/${traceId}`,
    );
    expect(rootDetail.status).toBe(200);
    expect(pluginDetail.status).toBe(200);
  });

  test("/blobs/:sha returns stored content and supports sha256: prefix", async () => {
    const content = "a".repeat(5000);
    const handle = collector.startTrace({});
    collector.recordLlmInput(handle, {
      provider: "x",
      model: "x",
      systemPrompt: content,
      historyMessagesCount: 0,
    });
    await collector.finalizeTrace(handle, { success: true });

    const detail = await storage.getTrace(handle.traceId);
    const ref = detail?.steps.find((s) => s.type === "llm_input");
    const sha = (ref as { systemPromptRef?: string }).systemPromptRef;
    expect(sha).toMatch(/^sha256:[0-9a-f]{64}$/);

    const res = await app.fetch(new Request(`http://localhost/blobs/${sha}`));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(content);
  });

  test("auth token rejects missing / wrong bearer and accepts matching one", async () => {
    const authApp = createApp({ storage, blobStore, collector, authToken: "secret" });

    const missing = await authApp.fetch(new Request("http://localhost/health"));
    expect(missing.status).toBe(401);

    const wrong = await authApp.fetch(
      new Request("http://localhost/health", {
        headers: { authorization: "Bearer wrong" },
      }),
    );
    expect(wrong.status).toBe(401);

    const ok = await authApp.fetch(
      new Request("http://localhost/health", {
        headers: { authorization: "Bearer secret" },
      }),
    );
    expect(ok.status).toBe(200);
  });

  test("status filter query param narrows /traces results", async () => {
    const h1 = collector.startTrace({ userMessage: "ok" });
    await collector.finalizeTrace(h1, { success: true });
    const h2 = collector.startTrace({ userMessage: "bad" });
    await collector.finalizeTrace(h2, { success: false, error: "fail" });

    const { body } = await fetchJson("/traces?status=failed");
    const typed = body as { items: Array<{ status: string }> };
    expect(typed.items).toHaveLength(1);
    expect(typed.items[0]?.status).toBe("failed");
  });
});
