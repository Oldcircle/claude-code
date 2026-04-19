import crypto from "node:crypto";
import type { BlobStore } from "./blob-store.js";
import { runDiagnostics } from "./diagnostics.js";
import { classifySystemPrompt } from "./promptClassifier.js";
import type { TraceStorage } from "./storage.js";
import type {
  AgentEndStep,
  ErrorStep,
  HistoryMessageSummary,
  LlmInputStep,
  LlmOutputStep,
  ToolCallStep,
  TraceDetail,
  TraceStatus,
  TraceStep,
} from "./types.js";

type Logger = {
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
};

type CreateCollectorParams = {
  storage: TraceStorage;
  blobStore?: BlobStore;
  logger?: Logger;
  timeoutMs?: number;
};

type ActiveTrace = {
  detail: TraceDetail;
  lastTouchedAt: number;
  nextStepId: number;
  pendingLlmInputAt?: number;
};

const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;
const TIMEOUT_WARNING = "trace timed out before agent_end was observed";
const PREVIEW_LIMIT = 2_000;
const BLOB_THRESHOLD = 4_000;

export type StartTraceInput = {
  sessionId?: string;
  sessionKey?: string;
  userMessage?: string;
  provider?: string;
  model?: string;
};

export type LlmInputInput = {
  provider: string;
  model: string;
  systemPrompt?: string;
  prompt?: string;
  historyMessagesCount: number;
  imagesCount?: number;
  historyMessageSummaries?: HistoryMessageSummary[];
};

export type LlmOutputInput = {
  provider: string;
  model: string;
  assistantTexts: string[];
  usage?: LlmOutputStep["usage"];
  durationMs?: number;
};

export type ToolCallInput = {
  toolName: string;
  toolCallId?: string;
  params: Record<string, unknown>;
};

export type ToolResultInput = {
  success: boolean;
  resultPreview?: string;
  resultFull?: unknown;
  error?: string;
  durationMs?: number;
};

export type FinalizeInput = {
  success: boolean;
  error?: string;
  messagesCount?: number;
  finalReply?: string;
};

/** Internal handle returned by startTrace; use to emit later steps. */
export type TraceHandle = {
  traceId: string;
};

export function createTraceCollector(params: CreateCollectorParams): TraceCollector {
  return new TraceCollector(params);
}

export class TraceCollector {
  private readonly storage: TraceStorage;
  private readonly blobStore?: BlobStore;
  private readonly logger?: Logger;
  private readonly timeoutMs: number;
  private readonly activeTraces = new Map<string, ActiveTrace>();
  private readonly pendingToolCalls = new Map<string, { traceId: string; at: number; input: ToolCallInput }>();

  constructor(params: CreateCollectorParams) {
    this.storage = params.storage;
    this.blobStore = params.blobStore;
    this.logger = params.logger;
    this.timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    const interval = Math.max(15_000, Math.floor(this.timeoutMs / 2));
    const timer = setInterval(() => {
      void this.flushTimedOut();
    }, interval);
    timer.unref?.();
  }

  get activeCount(): number {
    return this.activeTraces.size;
  }

  /**
   * Write arbitrary content to the blob store and return a `sha256:...` ref.
   * Used by cc-best instrumentation to preserve full history message bodies /
   * tool params / tool results so the viewer can fetch them on demand.
   */
  putBlob(content: string | undefined): string | undefined {
    if (!content) return undefined;
    if (!this.blobStore) return undefined;
    return `sha256:${this.blobStore.putSync(content)}`;
  }

  startTrace(input: StartTraceInput): TraceHandle {
    const traceId = generateTraceId();
    const runId = `run_${crypto.randomBytes(6).toString("hex")}`;
    const now = Date.now();

    const detail: TraceDetail = {
      schemaVersion: 1,
      traceId,
      runId,
      sessionId: input.sessionId,
      sessionKey: input.sessionKey ?? input.sessionId,
      startedAt: now,
      status: "running",
      provider: input.provider,
      model: input.model,
      userMessage: truncate(input.userMessage, PREVIEW_LIMIT),
      llmCalls: 0,
      toolCalls: 0,
      steps: [],
      warnings: [],
    };

    if (input.userMessage) {
      detail.steps.push({
        id: `s1`,
        type: "prompt",
        at: now,
        prompt: truncate(input.userMessage, PREVIEW_LIMIT) ?? "",
        messageCount: 1,
      });
    }

    this.activeTraces.set(traceId, {
      detail,
      lastTouchedAt: now,
      nextStepId: detail.steps.length + 1,
    });

    return { traceId };
  }

  recordLlmInput(handle: TraceHandle, input: LlmInputInput): void {
    const trace = this.touch(handle.traceId);
    if (!trace) return;

    const at = Date.now();
    trace.pendingLlmInputAt = at;

    const systemPromptRef = this.maybeStoreBlob(input.systemPrompt);
    const systemChars = input.systemPrompt?.length;

    const promptSections = input.systemPrompt
      ? classifySystemPrompt(input.systemPrompt, (body) => this.putBlob(body))
      : undefined;

    const step: LlmInputStep = {
      id: this.nextId(trace),
      type: "llm_input",
      at,
      provider: input.provider,
      model: input.model,
      prompt: truncate(input.prompt ?? "", PREVIEW_LIMIT) ?? "",
      systemPrompt: systemPromptRef ? undefined : truncate(input.systemPrompt, PREVIEW_LIMIT),
      systemPromptRef,
      historyMessagesCount: input.historyMessagesCount,
      imagesCount: input.imagesCount ?? 0,
      derived: {
        promptChars: input.prompt?.length ?? 0,
        systemPromptChars: systemChars,
      },
      promptSections,
      historyMessageSummaries: input.historyMessageSummaries,
    };

    trace.detail.steps.push(step);
    trace.detail.llmCalls += 1;
    if (!trace.detail.provider) trace.detail.provider = input.provider;
    if (!trace.detail.model) trace.detail.model = input.model;
  }

  recordLlmOutput(handle: TraceHandle, input: LlmOutputInput): void {
    const trace = this.touch(handle.traceId);
    if (!trace) return;

    const at = Date.now();
    const durationMs =
      input.durationMs ?? (trace.pendingLlmInputAt ? at - trace.pendingLlmInputAt : undefined);
    trace.pendingLlmInputAt = undefined;

    const step: LlmOutputStep = {
      id: this.nextId(trace),
      type: "llm_output",
      at,
      durationMs,
      provider: input.provider,
      model: input.model,
      assistantTexts: input.assistantTexts.map((t) => truncate(t, PREVIEW_LIMIT) ?? ""),
      usage: input.usage,
    };
    trace.detail.steps.push(step);

    if (input.usage) {
      trace.detail.totalInputTokens =
        (trace.detail.totalInputTokens ?? 0) + (input.usage.input ?? 0);
      trace.detail.totalOutputTokens =
        (trace.detail.totalOutputTokens ?? 0) + (input.usage.output ?? 0);
      trace.detail.totalCacheReadTokens =
        (trace.detail.totalCacheReadTokens ?? 0) + (input.usage.cacheRead ?? 0);
      trace.detail.totalCacheWriteTokens =
        (trace.detail.totalCacheWriteTokens ?? 0) + (input.usage.cacheWrite ?? 0);
    }
  }

  startToolCall(handle: TraceHandle, input: ToolCallInput): string {
    const toolCallId = input.toolCallId ?? `tc_${crypto.randomBytes(4).toString("hex")}`;
    this.pendingToolCalls.set(toolCallId, {
      traceId: handle.traceId,
      at: Date.now(),
      input: { ...input, toolCallId },
    });
    return toolCallId;
  }

  endToolCall(toolCallId: string, result: ToolResultInput): void {
    const pending = this.pendingToolCalls.get(toolCallId);
    if (!pending) return;
    this.pendingToolCalls.delete(toolCallId);

    const trace = this.touch(pending.traceId);
    if (!trace) return;

    const at = Date.now();
    const durationMs = result.durationMs ?? at - pending.at;
    const preview = result.resultPreview ?? previewUnknown(result.resultFull);

    // Always store the verbatim full result as a blob (regardless of size) so
    // the viewer can render long tool outputs without us bloating the detail JSON.
    const fullSerialized = serializeForBlob(result.resultFull);
    const resultFullRef = fullSerialized
      ? `sha256:${this.blobStore?.putSync(fullSerialized) ?? ""}`
      : undefined;

    const step: ToolCallStep = {
      id: this.nextId(trace),
      type: "tool_call",
      at: pending.at,
      durationMs,
      toolName: pending.input.toolName,
      toolCallId,
      params: redactParams(pending.input.params),
      resultPreview: truncate(preview, PREVIEW_LIMIT),
      resultFullRef: resultFullRef && resultFullRef !== "sha256:" ? resultFullRef : undefined,
      success: result.success,
      error: result.error,
    };
    trace.detail.steps.push(step);
    trace.detail.toolCalls += 1;
  }

  recordError(handle: TraceHandle, stage: string, message: string): void {
    const trace = this.touch(handle.traceId);
    if (!trace) return;
    const step: ErrorStep = {
      id: this.nextId(trace),
      type: "error",
      at: Date.now(),
      stage,
      message: truncate(message, PREVIEW_LIMIT) ?? "",
    };
    trace.detail.steps.push(step);
  }

  async finalizeTrace(handle: TraceHandle, input: FinalizeInput): Promise<void> {
    const trace = this.activeTraces.get(handle.traceId);
    if (!trace) return;

    const at = Date.now();
    const step: AgentEndStep = {
      id: this.nextId(trace),
      type: "agent_end",
      at,
      durationMs: at - trace.detail.startedAt,
      success: input.success,
      error: input.error,
      messagesCount: input.messagesCount ?? 0,
    };
    trace.detail.steps.push(step);

    trace.detail.endedAt = at;
    trace.detail.durationMs = at - trace.detail.startedAt;
    trace.detail.status = input.success ? "completed" : "failed";
    trace.detail.finalReplyPreview = truncate(input.finalReply, PREVIEW_LIMIT);
    trace.detail.warnings.push(...runDiagnostics(trace.detail));

    await this.persistAndRemove(handle.traceId, trace);
  }

  private async flushTimedOut(): Promise<void> {
    const now = Date.now();
    for (const [traceId, trace] of this.activeTraces) {
      if (now - trace.lastTouchedAt < this.timeoutMs) continue;
      trace.detail.status = "timed_out";
      trace.detail.warnings.push(TIMEOUT_WARNING);
      trace.detail.endedAt = now;
      trace.detail.durationMs = now - trace.detail.startedAt;
      await this.persistAndRemove(traceId, trace);
    }
  }

  private async persistAndRemove(traceId: string, trace: ActiveTrace): Promise<void> {
    this.activeTraces.delete(traceId);
    try {
      if (this.blobStore) await this.blobStore.flushPending();
      await this.storage.writeTrace(trace.detail);
    } catch (error) {
      this.logger?.error?.(`trace-collector: persist failed for ${traceId}: ${String(error)}`);
    }
  }

  private touch(traceId: string): ActiveTrace | undefined {
    const trace = this.activeTraces.get(traceId);
    if (trace) trace.lastTouchedAt = Date.now();
    return trace;
  }

  private nextId(trace: ActiveTrace): string {
    const id = `s${trace.nextStepId}`;
    trace.nextStepId += 1;
    return id;
  }

  private maybeStoreBlob(content: string | undefined): string | undefined {
    if (!content) return undefined;
    if (content.length < BLOB_THRESHOLD) return undefined;
    if (!this.blobStore) return undefined;
    return `sha256:${this.blobStore.putSync(content)}`;
  }
}

function generateTraceId(): string {
  return `tr_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
}

function truncate(input: string | undefined, limit: number): string | undefined {
  if (input == null) return undefined;
  if (input.length <= limit) return input;
  return `${input.slice(0, limit)}…[truncated ${input.length - limit} chars]`;
}

function previewUnknown(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function serializeForBlob(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") return value.length > 0 ? value : undefined;
  try {
    const json = JSON.stringify(value, null, 2);
    return json && json !== "{}" && json !== "null" ? json : undefined;
  } catch {
    return String(value);
  }
}

const SENSITIVE_KEY_PATTERN = /api[_-]?key|token|secret|password|auth/i;

function redactParams(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      out[key] = "[REDACTED]";
    } else if (typeof value === "string") {
      out[key] = value.length > PREVIEW_LIMIT ? `${value.slice(0, PREVIEW_LIMIT)}…` : value;
    } else {
      out[key] = value;
    }
  }
  return out;
}

export type { TraceStep };
