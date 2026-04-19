import { describe, expect, test } from "bun:test";
import { runDiagnostics } from "./diagnostics.js";
import type {
  LlmInputStep,
  LlmOutputStep,
  ToolCallStep,
  TraceDetail,
} from "./types.js";

function baseTrace(overrides: Partial<TraceDetail> = {}): TraceDetail {
  return {
    schemaVersion: 1,
    traceId: "tr_test",
    runId: "run_test",
    startedAt: 0,
    status: "completed",
    llmCalls: 1,
    toolCalls: 0,
    steps: [],
    warnings: [],
    ...overrides,
  };
}

function llmInput(overrides: Partial<LlmInputStep> = {}): LlmInputStep {
  return {
    id: "s1",
    type: "llm_input",
    at: 0,
    provider: "firstParty",
    model: "m",
    prompt: "",
    historyMessagesCount: 1,
    imagesCount: 0,
    derived: { promptChars: 0, systemPromptChars: 100 },
    ...overrides,
  };
}

function llmOutput(overrides: Partial<LlmOutputStep> = {}): LlmOutputStep {
  return {
    id: "s2",
    type: "llm_output",
    at: 0,
    provider: "firstParty",
    model: "m",
    assistantTexts: [],
    ...overrides,
  };
}

function toolCall(overrides: Partial<ToolCallStep> = {}): ToolCallStep {
  return {
    id: "s3",
    type: "tool_call",
    at: 0,
    toolName: "Bash",
    params: {},
    success: true,
    ...overrides,
  };
}

function hasRule(warnings: string[], ruleId: string): boolean {
  return warnings.some((w) => w.includes(`:${ruleId}]`));
}

describe("runDiagnostics", () => {
  test("clean trace yields no warnings", () => {
    const trace = baseTrace({
      totalInputTokens: 100,
      totalOutputTokens: 50,
      steps: [
        llmInput(),
        llmOutput({ durationMs: 1000 }),
      ],
    });
    expect(runDiagnostics(trace)).toEqual([]);
  });

  test("flags oversized system prompt", () => {
    const trace = baseTrace({
      steps: [
        llmInput({ derived: { promptChars: 0, systemPromptChars: 20_000 } }),
      ],
    });
    const warnings = runDiagnostics(trace);
    expect(hasRule(warnings, "system_prompt_too_large")).toBe(true);
  });

  test("flags too many history messages", () => {
    const trace = baseTrace({
      steps: [
        llmInput({ historyMessagesCount: 150 }),
      ],
    });
    const warnings = runDiagnostics(trace);
    expect(hasRule(warnings, "too_many_history_messages")).toBe(true);
  });

  test("flags high cache ratio (info)", () => {
    const trace = baseTrace({
      totalInputTokens: 10,
      totalCacheReadTokens: 990,
      steps: [llmInput(), llmOutput()],
    });
    const warnings = runDiagnostics(trace);
    expect(hasRule(warnings, "high_cache_ratio")).toBe(true);
  });

  test("cache ratio rule silent when no tokens recorded", () => {
    const trace = baseTrace({
      totalInputTokens: 0,
      totalCacheReadTokens: 0,
      steps: [llmInput(), llmOutput()],
    });
    expect(hasRule(runDiagnostics(trace), "high_cache_ratio")).toBe(false);
  });

  test("flags failed tool calls with error severity", () => {
    const trace = baseTrace({
      toolCalls: 2,
      steps: [
        llmInput(),
        toolCall({ toolName: "Bash", success: false }),
        toolCall({ id: "s4", toolName: "FileEdit", success: false }),
      ],
    });
    const warnings = runDiagnostics(trace);
    const entry = warnings.find((w) => w.includes(":tool_call_failure]"));
    expect(entry).toBeDefined();
    expect(entry).toContain("error");
    expect(entry).toContain("Bash");
  });

  test("flags slow LLM rounds", () => {
    const trace = baseTrace({
      steps: [llmInput(), llmOutput({ durationMs: 45_000 })],
    });
    expect(hasRule(runDiagnostics(trace), "slow_round")).toBe(true);
  });

  test("flags >20 tool calls as info", () => {
    const trace = baseTrace({
      toolCalls: 25,
      steps: [llmInput()],
    });
    expect(hasRule(runDiagnostics(trace), "many_tool_calls")).toBe(true);
  });

  test("flags suspiciously low output tokens when model loops across many rounds", () => {
    const trace = baseTrace({
      llmCalls: 5,
      totalInputTokens: 100,
      totalOutputTokens: 5,
      steps: [llmInput()],
    });
    expect(hasRule(runDiagnostics(trace), "suspiciously_low_output")).toBe(true);
  });

  test("does not flag a single-round short answer as suspicious", () => {
    const trace = baseTrace({
      llmCalls: 1,
      totalInputTokens: 100,
      totalOutputTokens: 3,
      steps: [llmInput()],
    });
    expect(hasRule(runDiagnostics(trace), "suspiciously_low_output")).toBe(false);
  });

  test("warnings include severity prefix", () => {
    const trace = baseTrace({
      steps: [llmInput({ derived: { promptChars: 0, systemPromptChars: 30_000 } })],
    });
    const warnings = runDiagnostics(trace);
    expect(warnings[0]).toMatch(/^\[warning:system_prompt_too_large\]/);
  });
});
