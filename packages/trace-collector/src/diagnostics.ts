/**
 * Diagnostic rules for a completed trace.
 *
 * Runs a set of heuristic checks against a TraceDetail and returns warning
 * strings to be stored on `detail.warnings[]`. The rules mirror the 7 built-in
 * rules from Oldcircle/trace-viewer (see README), adapted for Claude Code's
 * data shape.
 *
 * All rules are pure functions of the trace — no IO, no mutation.
 */

import type {
  LlmInputStep,
  LlmOutputStep,
  ToolCallStep,
  TraceDetail,
} from "./types.js";

export type DiagnosticRule = {
  id: string;
  severity: "info" | "warning" | "error";
  check: (trace: TraceDetail) => string | null;
};

const SYSTEM_PROMPT_CHARS_WARN = 15_000;
const HISTORY_MESSAGES_WARN = 100;
const CACHE_RATIO_INFO = 0.95;
const SLOW_ROUND_MS = 30_000;
const TOOL_CALLS_MANY_INFO = 20;
const LOW_OUTPUT_TOKENS_WARN = 10;

export const RULES: DiagnosticRule[] = [
  {
    id: "system_prompt_too_large",
    severity: "warning",
    check: (trace) => {
      const first = firstLlmInput(trace);
      const chars = first?.derived?.systemPromptChars ?? 0;
      if (chars > SYSTEM_PROMPT_CHARS_WARN) {
        return `system prompt is ${chars.toLocaleString()} chars (> ${SYSTEM_PROMPT_CHARS_WARN.toLocaleString()}) — consider trimming`;
      }
      return null;
    },
  },
  {
    id: "too_many_history_messages",
    severity: "warning",
    check: (trace) => {
      const last = lastLlmInput(trace);
      const count = last?.historyMessagesCount ?? 0;
      if (count > HISTORY_MESSAGES_WARN) {
        return `${count} history messages at the final round — compaction may be overdue`;
      }
      return null;
    },
  },
  {
    id: "high_cache_ratio",
    severity: "info",
    check: (trace) => {
      const input = trace.totalInputTokens ?? 0;
      const cacheRead = trace.totalCacheReadTokens ?? 0;
      const total = input + cacheRead;
      if (total === 0) return null;
      const ratio = cacheRead / total;
      if (ratio >= CACHE_RATIO_INFO) {
        return `cache hit ratio ${(ratio * 100).toFixed(1)}% — most input served from cache`;
      }
      return null;
    },
  },
  {
    id: "tool_call_failure",
    severity: "error",
    check: (trace) => {
      const failed = toolCalls(trace).filter((t) => !t.success);
      if (failed.length === 0) return null;
      const names = failed.map((t) => t.toolName).join(", ");
      return `${failed.length} tool call(s) failed: ${names}`;
    },
  },
  {
    id: "slow_round",
    severity: "warning",
    check: (trace) => {
      const slow = llmOutputs(trace).filter((s) => (s.durationMs ?? 0) > SLOW_ROUND_MS);
      if (slow.length === 0) return null;
      const maxMs = Math.max(...slow.map((s) => s.durationMs ?? 0));
      return `${slow.length} slow LLM round(s) — longest ${(maxMs / 1000).toFixed(1)}s`;
    },
  },
  {
    id: "many_tool_calls",
    severity: "info",
    check: (trace) => {
      if (trace.toolCalls > TOOL_CALLS_MANY_INFO) {
        return `${trace.toolCalls} tool calls in this run — agent may be working too fine-grained`;
      }
      return null;
    },
  },
  {
    id: "suspiciously_low_output",
    severity: "warning",
    check: (trace) => {
      const output = trace.totalOutputTokens ?? 0;
      const calls = trace.llmCalls;
      // Only flag genuine loops: multiple LLM rounds (>= 3) with tiny average
      // output per call. A single-round short answer is normal behavior.
      if (calls >= 3 && output / calls < LOW_OUTPUT_TOKENS_WARN / 2) {
        return `only ${output} total output tokens across ${calls} calls — model may be looping`;
      }
      return null;
    },
  },
];

export function runDiagnostics(trace: TraceDetail): string[] {
  const warnings: string[] = [];
  for (const rule of RULES) {
    const msg = rule.check(trace);
    if (msg) warnings.push(`[${rule.severity}:${rule.id}] ${msg}`);
  }
  return warnings;
}

function firstLlmInput(trace: TraceDetail): LlmInputStep | undefined {
  return trace.steps.find((s) => s.type === "llm_input") as LlmInputStep | undefined;
}

function lastLlmInput(trace: TraceDetail): LlmInputStep | undefined {
  for (let i = trace.steps.length - 1; i >= 0; i -= 1) {
    const step = trace.steps[i];
    if (step?.type === "llm_input") return step as LlmInputStep;
  }
  return undefined;
}

function llmOutputs(trace: TraceDetail): LlmOutputStep[] {
  return trace.steps.filter((s): s is LlmOutputStep => s.type === "llm_output");
}

function toolCalls(trace: TraceDetail): ToolCallStep[] {
  return trace.steps.filter((s): s is ToolCallStep => s.type === "tool_call");
}
