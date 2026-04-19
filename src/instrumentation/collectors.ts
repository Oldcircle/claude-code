/**
 * Trace collector emit proxy (thin layer on top of @anthropic/trace-collector).
 *
 * Gated by feature('TRACE_COLLECTOR') — when the flag is off at compile time,
 * dead-code elimination strips all bodies. When on but the collector module
 * hasn't mounted yet, every emit silently no-ops.
 *
 * Usage:
 *   import * as trace from 'src/instrumentation/collectors'
 *
 *   await trace.mountTraceCollector()
 *
 *   const handle = trace.startTrace({ sessionId, userMessage })
 *   trace.recordLlmInput(handle, {...})
 *   trace.recordLlmOutput(handle, {...})
 *   await trace.finalizeTrace(handle, {...})
 */

import { AsyncLocalStorage } from 'async_hooks'
import { feature } from 'bun:bundle'
import type {
  FinalizeInput,
  LlmInputInput,
  LlmOutputInput,
  StartTraceInput,
  ToolCallInput,
  ToolResultInput,
  TraceHandle,
} from '@anthropic/trace-collector'

type CollectorModule = typeof import('@anthropic/trace-collector')

let mod: CollectorModule | null = null
let mounted = false

/**
 * Trace handle is stored in AsyncLocalStorage so that concurrent LLM calls
 * (e.g. main query() + fire-and-forget session naming) each carry their own
 * handle without stepping on each other. Same pattern as workloadContext.ts.
 *
 * Each `query()` entry runs its body inside runWithTraceContext(), which
 * establishes a fresh store. set/get operate on that store.
 */
type TraceStore = { handle: TraceHandle | null }
const traceStorage = new AsyncLocalStorage<TraceStore>()

export function setCurrentTraceHandle(handle: TraceHandle | null): void {
  const store = traceStorage.getStore()
  if (store) {
    store.handle = handle
  }
}

export function getCurrentTraceHandle(): TraceHandle | null {
  return traceStorage.getStore()?.handle ?? null
}

/**
 * Establish a new trace context. Everything called synchronously or
 * asynchronously inside `fn` can read/write the trace handle via
 * get/setCurrentTraceHandle, and that state is isolated from siblings.
 */
export function runWithTraceContext<T>(
  initialHandle: TraceHandle | null,
  fn: () => T,
): T {
  return traceStorage.run({ handle: initialHandle }, fn)
}

/**
 * Wrap an async generator in a fresh trace context. Each `.next()` call
 * (including the initial one) runs inside `als.run()`, so the generator body
 * and anything it awaits — including sub-generators and deeply nested helpers
 * — observes the isolated trace store.
 *
 * Why a per-next `als.run()` instead of a single wrapping call: AsyncLocalStorage
 * only preserves the context for SYNCHRONOUS code and microtasks scheduled by
 * the run callback. A generator's body executes piecewise on each resumption,
 * and without wrapping every `.next()` call, later resumptions observe the
 * OUTER (store-less) context. Verified empirically: without this wrapper the
 * handle set via setCurrentTraceHandle became null before the first yield.
 */
export async function* wrapAsyncGeneratorWithTraceContext<T, TReturn>(
  initialHandle: TraceHandle | null,
  factory: () => AsyncGenerator<T, TReturn, unknown>,
): AsyncGenerator<T, TReturn, unknown> {
  const store: TraceStore = { handle: initialHandle }
  const gen = traceStorage.run(store, factory)
  try {
    while (true) {
      const result = await traceStorage.run(store, () => gen.next())
      if (result.done) return result.value
      yield result.value
    }
  } finally {
    await traceStorage.run(store, () => gen.return?.(undefined as TReturn))
  }
}

export async function mountTraceCollector(): Promise<void> {
  if (feature('TRACE_COLLECTOR')) {
    if (mounted) return
    mounted = true
    try {
      mod = await import('@anthropic/trace-collector')
    } catch (err) {
      mod = null
      mounted = false
      console.warn('[trace-collector] module load failed:', err)
      return
    }
    // Starting the HTTP server is best-effort: if the port is already bound
    // (e.g. a standalone collector is running) traces still get recorded to
    // ~/.claudecode/traces — we just don't re-expose the read API here.
    try {
      const { host, port } = await mod.startEmbeddedServer()
      console.log(`[trace-collector] listening on http://${host}:${port}`)
    } catch (err) {
      console.warn(
        '[trace-collector] HTTP server bind failed (traces still recorded to disk):',
        err instanceof Error ? err.message : err,
      )
    }
  }
}

export function startTrace(input: StartTraceInput): TraceHandle | null {
  if (feature('TRACE_COLLECTOR')) {
    if (!mod) return null
    return mod.getCollector().startTrace(input)
  }
  return null
}

export function putBlob(content: string | undefined): string | undefined {
  if (feature('TRACE_COLLECTOR')) {
    if (!mod) return undefined
    return mod.getCollector().putBlob(content)
  }
  return undefined
}

export function recordLlmInput(
  handle: TraceHandle | null,
  input: LlmInputInput,
): void {
  if (feature('TRACE_COLLECTOR')) {
    if (!handle || !mod) return
    mod.getCollector().recordLlmInput(handle, input)
  }
}

export function recordLlmOutput(
  handle: TraceHandle | null,
  input: LlmOutputInput,
): void {
  if (feature('TRACE_COLLECTOR')) {
    if (!handle || !mod) return
    mod.getCollector().recordLlmOutput(handle, input)
  }
}

export function startToolCall(
  handle: TraceHandle | null,
  input: ToolCallInput,
): string | null {
  if (feature('TRACE_COLLECTOR')) {
    if (!handle || !mod) return null
    return mod.getCollector().startToolCall(handle, input)
  }
  return null
}

export function endToolCall(id: string | null, result: ToolResultInput): void {
  if (feature('TRACE_COLLECTOR')) {
    if (!id || !mod) return
    mod.getCollector().endToolCall(id, result)
  }
}

export function recordError(
  handle: TraceHandle | null,
  stage: string,
  message: string,
): void {
  if (feature('TRACE_COLLECTOR')) {
    if (!handle || !mod) return
    mod.getCollector().recordError(handle, stage, message)
  }
}

export async function finalizeTrace(
  handle: TraceHandle | null,
  input: FinalizeInput,
): Promise<void> {
  if (feature('TRACE_COLLECTOR')) {
    if (!handle || !mod) return
    await mod.getCollector().finalizeTrace(handle, input)
  }
}

export type { TraceHandle }
