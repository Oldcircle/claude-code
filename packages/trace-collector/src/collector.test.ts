import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { BlobStore } from "./blob-store.js";
import { createTraceCollector, TraceCollector } from "./collector.js";
import { TraceStorage } from "./storage.js";

let rootDir: string;
let storage: TraceStorage;
let blobStore: BlobStore;
let collector: TraceCollector;

beforeEach(async () => {
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "trace-collector-"));
  storage = new TraceStorage({ rootDir });
  blobStore = new BlobStore(path.join(rootDir, "blobs"));
  collector = createTraceCollector({ storage, blobStore, timeoutMs: 500 });
});

afterEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

describe("TraceCollector", () => {
  test("start → llm_input → llm_output → finalize produces a persisted trace with 4 steps", async () => {
    const handle = collector.startTrace({
      sessionId: "sess_1",
      userMessage: "what is 2+2",
      provider: "firstParty",
      model: "claude-sonnet-4-6",
    });

    collector.recordLlmInput(handle, {
      provider: "firstParty",
      model: "claude-sonnet-4-6",
      systemPrompt: "You are helpful",
      historyMessagesCount: 2,
    });

    collector.recordLlmOutput(handle, {
      provider: "firstParty",
      model: "claude-sonnet-4-6",
      assistantTexts: ["4"],
      usage: { input: 100, output: 1, cacheRead: 50, cacheWrite: 0 },
    });

    await collector.finalizeTrace(handle, {
      success: true,
      messagesCount: 3,
      finalReply: "4",
    });

    const detail = await storage.getTrace(handle.traceId);
    expect(detail).not.toBeNull();
    expect(detail?.status).toBe("completed");
    expect(detail?.llmCalls).toBe(1);
    expect(detail?.steps.map((s) => s.type)).toEqual([
      "prompt",
      "llm_input",
      "llm_output",
      "agent_end",
    ]);
    expect(detail?.totalInputTokens).toBe(100);
    expect(detail?.totalOutputTokens).toBe(1);
    expect(detail?.totalCacheReadTokens).toBe(50);
    expect(detail?.finalReplyPreview).toBe("4");
  });

  test("multiple LLM rounds aggregate usage totals correctly", async () => {
    const handle = collector.startTrace({ userMessage: "hi" });
    for (let i = 0; i < 3; i += 1) {
      collector.recordLlmInput(handle, {
        provider: "firstParty",
        model: "claude-sonnet-4-6",
        historyMessagesCount: i + 1,
      });
      collector.recordLlmOutput(handle, {
        provider: "firstParty",
        model: "claude-sonnet-4-6",
        assistantTexts: [`round ${i}`],
        usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0 },
      });
    }
    await collector.finalizeTrace(handle, { success: true });

    const detail = await storage.getTrace(handle.traceId);
    expect(detail?.llmCalls).toBe(3);
    expect(detail?.totalInputTokens).toBe(30);
    expect(detail?.totalOutputTokens).toBe(15);
    expect(detail?.totalCacheReadTokens).toBe(6);
  });

  test("large system prompt is moved to blob store with sha256 reference", async () => {
    const big = "a".repeat(5000);
    const handle = collector.startTrace({});
    collector.recordLlmInput(handle, {
      provider: "firstParty",
      model: "x",
      systemPrompt: big,
      historyMessagesCount: 0,
    });
    collector.recordLlmOutput(handle, {
      provider: "firstParty",
      model: "x",
      assistantTexts: ["ok"],
    });
    await collector.finalizeTrace(handle, { success: true });

    const detail = await storage.getTrace(handle.traceId);
    const llmInput = detail?.steps.find((s) => s.type === "llm_input");
    expect(llmInput).toBeDefined();
    if (llmInput && llmInput.type === "llm_input") {
      expect(llmInput.systemPromptRef).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(llmInput.systemPrompt).toBeUndefined();
      expect(llmInput.derived?.systemPromptChars).toBe(5000);
    }

    const blobSha = (llmInput as { systemPromptRef?: string }).systemPromptRef?.replace(
      /^sha256:/,
      "",
    );
    expect(blobSha).toBeDefined();
    if (blobSha) {
      expect(await blobStore.get(blobSha)).toBe(big);
    }
  });

  test("small system prompt stays inline (no blob reference)", async () => {
    const handle = collector.startTrace({});
    collector.recordLlmInput(handle, {
      provider: "firstParty",
      model: "x",
      systemPrompt: "short",
      historyMessagesCount: 0,
    });
    collector.recordLlmOutput(handle, {
      provider: "firstParty",
      model: "x",
      assistantTexts: [],
    });
    await collector.finalizeTrace(handle, { success: true });

    const detail = await storage.getTrace(handle.traceId);
    const llmInput = detail?.steps.find((s) => s.type === "llm_input");
    if (llmInput && llmInput.type === "llm_input") {
      expect(llmInput.systemPromptRef).toBeUndefined();
      expect(llmInput.systemPrompt).toBe("short");
    }
  });

  test("tool call lifecycle records param + result + success + duration", async () => {
    const handle = collector.startTrace({});
    const toolId = collector.startToolCall(handle, {
      toolName: "Bash",
      params: { command: "ls" },
    });
    collector.endToolCall(toolId, {
      success: true,
      resultPreview: "file1\nfile2",
    });
    await collector.finalizeTrace(handle, { success: true });

    const detail = await storage.getTrace(handle.traceId);
    const toolStep = detail?.steps.find((s) => s.type === "tool_call");
    expect(toolStep).toBeDefined();
    if (toolStep && toolStep.type === "tool_call") {
      expect(toolStep.toolName).toBe("Bash");
      expect(toolStep.params).toEqual({ command: "ls" });
      expect(toolStep.success).toBe(true);
      expect(toolStep.resultPreview).toBe("file1\nfile2");
      expect(typeof toolStep.durationMs).toBe("number");
    }
    expect(detail?.toolCalls).toBe(1);
  });

  test("sensitive keys in tool params are redacted", async () => {
    const handle = collector.startTrace({});
    const toolId = collector.startToolCall(handle, {
      toolName: "HttpCall",
      params: { api_key: "secret123", payload: "visible" },
    });
    collector.endToolCall(toolId, { success: true });
    await collector.finalizeTrace(handle, { success: true });

    const detail = await storage.getTrace(handle.traceId);
    const toolStep = detail?.steps.find((s) => s.type === "tool_call");
    if (toolStep && toolStep.type === "tool_call") {
      expect(toolStep.params.api_key).toBe("[REDACTED]");
      expect(toolStep.params.payload).toBe("visible");
    }
  });

  test("failed tool call records error and success=false", async () => {
    const handle = collector.startTrace({});
    const toolId = collector.startToolCall(handle, {
      toolName: "Bash",
      params: { command: "bogus" },
    });
    collector.endToolCall(toolId, { success: false, error: "command not found" });
    await collector.finalizeTrace(handle, { success: true });

    const detail = await storage.getTrace(handle.traceId);
    const toolStep = detail?.steps.find((s) => s.type === "tool_call");
    if (toolStep && toolStep.type === "tool_call") {
      expect(toolStep.success).toBe(false);
      expect(toolStep.error).toBe("command not found");
    }
  });

  test("finalize with success=false sets status to failed", async () => {
    const handle = collector.startTrace({});
    await collector.finalizeTrace(handle, { success: false, error: "boom" });

    const detail = await storage.getTrace(handle.traceId);
    expect(detail?.status).toBe("failed");
  });

  test("recordError appends an error step but does not finalize", async () => {
    const handle = collector.startTrace({});
    collector.recordError(handle, "query", "network down");
    await collector.finalizeTrace(handle, { success: false });

    const detail = await storage.getTrace(handle.traceId);
    const errorStep = detail?.steps.find((s) => s.type === "error");
    expect(errorStep).toBeDefined();
    if (errorStep && errorStep.type === "error") {
      expect(errorStep.stage).toBe("query");
      expect(errorStep.message).toBe("network down");
    }
  });

  test("emits to non-existent trace handle are silent (no throw)", () => {
    expect(() =>
      collector.recordLlmInput(
        { traceId: "tr_missing" },
        { provider: "x", model: "x", historyMessagesCount: 0 },
      ),
    ).not.toThrow();
  });

  test("activeCount tracks in-flight traces; drops to zero after finalize", async () => {
    const handle = collector.startTrace({});
    expect(collector.activeCount).toBe(1);
    await collector.finalizeTrace(handle, { success: true });
    expect(collector.activeCount).toBe(0);
  });
});
