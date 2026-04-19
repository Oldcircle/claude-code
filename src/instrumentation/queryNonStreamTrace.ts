/**
 * Tracing wrapper for queryModelWithoutStreaming.
 *
 * Covers side-channel LLM calls that don't go through the main agent loop:
 * session naming (generateSessionTitle → queryHaiku → queryModelWithoutStreaming),
 * away summaries, prompt hooks, skill improvement, agent generation, etc.
 *
 * Behavior:
 * - If there's a current trace handle (we're inside a parent query()), emit
 *   llm_input/llm_output into that trace — the side call shows up as an
 *   extra round nested in the parent pipeline.
 * - If there's no current handle (true background/fire-and-forget, e.g.
 *   session naming before query() wraps the REPL turn), create a dedicated
 *   top-level trace in its own ALS frame so it appears as an independent
 *   entry in the viewer's trace list.
 */

import { feature } from 'bun:bundle'
import { getAPIProvider } from '../utils/model/providers.js'
import {
  finalizeTrace,
  getCurrentTraceHandle,
  recordLlmInput,
  recordLlmOutput,
  runWithTraceContext,
  setCurrentTraceHandle,
  startTrace,
} from './collectors.js'
import { getSessionId } from '../bootstrap/state.js'
import type { AssistantMessage, Message } from '../types/message.js'
import type { SystemPrompt } from '../utils/systemPromptType.js'
import type { ThinkingConfig } from '../utils/thinking.js'
import type { Tools } from '../Tool.js'
import type { Options } from '../services/api/claude.js'

// Locally mirrored signature of queryModelWithoutStreaming to avoid a circular
// import between this file and src/services/api/claude.ts (which now imports
// traceQueryWithoutStreaming from here).
type NonStreamParams = {
  messages: Message[]
  systemPrompt: SystemPrompt
  thinkingConfig: ThinkingConfig
  tools: Tools
  signal: AbortSignal
  options: Options
}
type NonStreamResult = AssistantMessage
type NonStreamFn = (params: NonStreamParams) => Promise<NonStreamResult>

export function traceQueryWithoutStreaming(fn: NonStreamFn): NonStreamFn {
  if (feature('TRACE_COLLECTOR')) {
    const wrapped = async (params: NonStreamParams): Promise<NonStreamResult> => {
      const parentHandle = getCurrentTraceHandle()
      if (parentHandle) {
        return emitIntoParent(fn, params, parentHandle)
      }
      return runWithTraceContext(null, () => emitAsStandalone(fn, params))
    }
    return wrapped as NonStreamFn
  }
  return fn
}

async function emitIntoParent(
  fn: NonStreamFn,
  params: NonStreamParams,
  handle: NonNullable<ReturnType<typeof getCurrentTraceHandle>>,
): Promise<NonStreamResult> {
  const startedAt = Date.now()
  recordLlmInput(handle, {
    provider: getAPIProvider(),
    model: params.options.model,
    systemPrompt: serializeSystem(params.systemPrompt),
    historyMessagesCount: params.messages.length,
    imagesCount: 0,
  })
  try {
    const result = await fn(params)
    recordLlmOutput(handle, {
      provider: getAPIProvider(),
      model: params.options.model,
      assistantTexts: extractAssistantText(result),
      usage: mapUsage(result),
      durationMs: Date.now() - startedAt,
    })
    return result
  } catch (err) {
    recordLlmOutput(handle, {
      provider: getAPIProvider(),
      model: params.options.model,
      assistantTexts: [],
      durationMs: Date.now() - startedAt,
    })
    throw err
  }
}

async function emitAsStandalone(
  fn: NonStreamFn,
  params: NonStreamParams,
): Promise<NonStreamResult> {
  const provider = getAPIProvider()
  const model = params.options.model
  const handle = startTrace({
    sessionId: getSessionId(),
    sessionKey: getSessionId(),
    userMessage: summarizePromptFor(params),
    provider,
    model,
  })
  setCurrentTraceHandle(handle)

  const startedAt = Date.now()
  recordLlmInput(handle, {
    provider,
    model,
    systemPrompt: serializeSystem(params.systemPrompt),
    historyMessagesCount: params.messages.length,
    imagesCount: 0,
  })
  try {
    const result = await fn(params)
    const assistantTexts = extractAssistantText(result)
    recordLlmOutput(handle, {
      provider,
      model,
      assistantTexts,
      usage: mapUsage(result),
      durationMs: Date.now() - startedAt,
    })
    await finalizeTrace(handle, {
      success: true,
      messagesCount: params.messages.length + 1,
      finalReply: assistantTexts[0] ?? '',
    })
    setCurrentTraceHandle(null)
    return result
  } catch (err) {
    await finalizeTrace(handle, {
      success: false,
      error: err instanceof Error ? err.message : String(err),
      messagesCount: params.messages.length,
    })
    setCurrentTraceHandle(null)
    throw err
  }
}

function serializeSystem(systemPrompt: unknown): string | undefined {
  if (!systemPrompt) return undefined
  if (typeof systemPrompt === 'string') return systemPrompt
  if (Array.isArray(systemPrompt)) {
    return systemPrompt
      .map((block) => {
        if (typeof block === 'string') return block
        if (block && typeof block === 'object' && 'text' in block) {
          return String((block as { text: unknown }).text)
        }
        return ''
      })
      .join('\n')
  }
  try {
    return JSON.stringify(systemPrompt)
  } catch {
    return undefined
  }
}

function extractAssistantText(msg: NonStreamResult): string[] {
  const content = msg.message?.content
  if (!Array.isArray(content)) return []
  const out: string[] = []
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      'type' in block &&
      (block as { type?: string }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      out.push((block as { text: string }).text)
    }
  }
  return out
}

function mapUsage(msg: NonStreamResult) {
  const raw = msg.message?.usage as Record<string, unknown> | undefined
  if (!raw) return undefined
  const input = asNumber(raw.input_tokens)
  const output = asNumber(raw.output_tokens)
  const cacheRead = asNumber(raw.cache_read_input_tokens)
  const cacheWrite = asNumber(raw.cache_creation_input_tokens)
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total:
      (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) ||
      undefined,
  }
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' ? v : undefined
}

function summarizePromptFor(params: NonStreamParams): string {
  const last = params.messages[params.messages.length - 1]
  const content = last?.message?.content
  if (typeof content === 'string') return content.slice(0, 200)
  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        block &&
        typeof block === 'object' &&
        'type' in block &&
        (block as { type?: string }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string'
      ) {
        return (block as { text: string }).text.slice(0, 200)
      }
    }
  }
  return '[non-streaming LLM call]'
}
