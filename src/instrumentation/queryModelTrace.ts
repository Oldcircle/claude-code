/**
 * Tracing wrapper around queryModelWithStreaming.
 *
 * Wraps the call-model generator to emit llm_input/llm_output events to the
 * trace-collector. The wrapper is transparent — it yields every message
 * produced by the underlying generator unchanged. Events are only emitted when
 * FEATURE_TRACE_COLLECTOR is on AND a current trace handle exists (set by
 * QueryEngine at run start).
 */

import { feature } from 'bun:bundle'
import type { queryModelWithStreaming } from '../services/api/claude.js'
import type { AssistantMessage, Message } from '../types/message.js'
import { getAPIProvider } from '../utils/model/providers.js'
import {
  getCurrentTraceHandle,
  putBlob,
  recordLlmInput,
  recordLlmOutput,
} from './collectors.js'

type CallModel = typeof queryModelWithStreaming

/**
 * Wrap queryModelWithStreaming with trace emission. When trace is off at
 * compile time, returns the original fn untouched (no wrapper overhead).
 */
export function traceCallModel(fn: CallModel): CallModel {
  if (feature('TRACE_COLLECTOR')) {
    return async function* tracedCallModel(params) {
      const handle = getCurrentTraceHandle()
      if (!handle) {
        yield* fn(params)
        return
      }

      const startedAt = Date.now()
      recordLlmInput(handle, {
        provider: getAPIProvider(),
        model: params.options.model,
        systemPrompt: serializeSystem(params.systemPrompt),
        historyMessagesCount: params.messages.length,
        imagesCount: countImages(params.messages),
        historyMessageSummaries: summarizeHistory(params.messages),
      })

      const assistantTexts: string[] = []
      let lastUsage: Record<string, unknown> | undefined

      try {
        for await (const msg of fn(params)) {
          if (isAssistantMessage(msg)) {
            collectAssistantText(msg, assistantTexts)
            const usage = msg.message?.usage
            if (usage && typeof usage === 'object') {
              lastUsage = usage as Record<string, unknown>
            }
          }
          yield msg
        }
      } finally {
        recordLlmOutput(handle, {
          provider: getAPIProvider(),
          model: params.options.model,
          assistantTexts,
          usage: mapUsage(lastUsage),
          durationMs: Date.now() - startedAt,
        })
      }
    }
  }
  return fn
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

function countImages(messages: Message[]): number {
  let count = 0
  for (const msg of messages) {
    const content = msg.message?.content
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === 'object' && 'type' in block && block.type === 'image') {
          count += 1
        }
      }
    }
  }
  return count
}

function summarizeHistory(messages: Message[]) {
  return messages.map((msg) => {
    const role = msg.message?.role ?? msg.type ?? 'unknown'
    const content = msg.message?.content
    let chars = 0
    let hasToolCall = false
    let hasToolResult = false

    if (typeof content === 'string') {
      chars = content.length
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        const b = block as { type?: string; text?: unknown; content?: unknown }
        if (b.type === 'text' && typeof b.text === 'string') {
          chars += b.text.length
        } else if (b.type === 'tool_use') {
          hasToolCall = true
          try {
            chars += JSON.stringify(b).length
          } catch {
            /* ignore */
          }
        } else if (b.type === 'tool_result') {
          hasToolResult = true
          if (typeof b.content === 'string') {
            chars += b.content.length
          } else {
            try {
              chars += JSON.stringify(b.content).length
            } catch {
              /* ignore */
            }
          }
        }
      }
    }

    // Store the full serialized message content as a blob so the viewer can
    // fetch the verbatim body on demand. The summary itself stays small.
    const serialized = serializeMessageContent(content)
    const contentRef = putBlob(serialized)

    return { role, chars, hasToolCall, hasToolResult, contentRef }
  })
}

function serializeMessageContent(content: unknown): string {
  if (content == null) return ''
  if (typeof content === 'string') return content
  try {
    return JSON.stringify(content, null, 2)
  } catch {
    return String(content)
  }
}

function isAssistantMessage(msg: unknown): msg is AssistantMessage {
  return (
    msg != null &&
    typeof msg === 'object' &&
    'type' in msg &&
    (msg as { type: unknown }).type === 'assistant'
  )
}

function collectAssistantText(msg: AssistantMessage, out: string[]): void {
  const content = msg.message?.content
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (block && typeof block === 'object' && 'type' in block) {
      const b = block as { type: string; text?: unknown }
      if (b.type === 'text' && typeof b.text === 'string') {
        out.push(b.text)
      }
    }
  }
}

function mapUsage(raw: Record<string, unknown> | undefined) {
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
      (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) || undefined,
  }
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' ? v : undefined
}
