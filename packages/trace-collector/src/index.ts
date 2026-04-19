/**
 * @anthropic/trace-collector
 *
 * Public exports + singleton helpers for embedded use inside cc-best.
 *
 * Two usage modes:
 *
 *  1. Standalone dev server (for quick testing without booting cc-best):
 *       bun run dev
 *     Starts a Hono server on 127.0.0.1:18790 with just the /health endpoint
 *     and an empty collector.
 *
 *  2. Embedded in cc-best:
 *       import { startEmbeddedServer, getCollector } from '@anthropic/trace-collector'
 *       await startEmbeddedServer()            // starts HTTP server for viewer
 *       const handle = getCollector().startTrace({...})
 *       getCollector().recordLlmInput(handle, {...})
 *       ...
 *       await getCollector().finalizeTrace(handle, {...})
 */

import os from "node:os";
import path from "node:path";
import { createApp } from "./api.js";
import { BlobStore } from "./blob-store.js";
import { createTraceCollector, TraceCollector } from "./collector.js";
import { TraceStorage } from "./storage.js";

export { TraceCollector, createTraceCollector } from "./collector.js";
export { TraceStorage } from "./storage.js";
export { BlobStore } from "./blob-store.js";
export { createApp } from "./api.js";
export type * from "./types.js";
export type {
  FinalizeInput,
  LlmInputInput,
  LlmOutputInput,
  StartTraceInput,
  ToolCallInput,
  ToolResultInput,
  TraceHandle,
} from "./collector.js";

type CollectorConfig = {
  rootDir?: string;
  port?: number;
  host?: string;
  authToken?: string;
};

type Runtime = {
  collector: TraceCollector;
  storage: TraceStorage;
  blobStore: BlobStore;
  server?: { stop: () => Promise<void> };
};

let runtime: Runtime | null = null;

function resolveConfig(config?: CollectorConfig) {
  const rootDir =
    config?.rootDir ??
    process.env.TRACE_COLLECTOR_ROOT ??
    path.join(os.homedir(), ".claudecode", "traces");
  const port = config?.port ?? Number(process.env.TRACE_COLLECTOR_PORT ?? 18790);
  const host = config?.host ?? process.env.TRACE_COLLECTOR_HOST ?? "127.0.0.1";
  const authToken = config?.authToken ?? process.env.TRACE_COLLECTOR_TOKEN;
  return { rootDir, port, host, authToken };
}

function ensureRuntime(config?: CollectorConfig): Runtime {
  if (runtime) return runtime;
  const { rootDir } = resolveConfig(config);
  const storage = new TraceStorage({ rootDir });
  const blobStore = new BlobStore(path.join(rootDir, "blobs"));
  const collector = createTraceCollector({ storage, blobStore });
  runtime = { collector, storage, blobStore };
  return runtime;
}

export function getCollector(config?: CollectorConfig): TraceCollector {
  return ensureRuntime(config).collector;
}

export async function startEmbeddedServer(
  config?: CollectorConfig,
): Promise<{ stop: () => Promise<void>; port: number; host: string }> {
  const rt = ensureRuntime(config);
  if (rt.server) {
    const { port, host } = resolveConfig(config);
    return { stop: rt.server.stop, port, host };
  }

  const { port, host, authToken } = resolveConfig(config);
  const app = createApp({
    storage: rt.storage,
    blobStore: rt.blobStore,
    collector: rt.collector,
    authToken,
  });

  const server = Bun.serve({
    port,
    hostname: host,
    fetch: app.fetch,
  });

  rt.server = {
    stop: async () => {
      await server.stop();
    },
  };

  return { stop: rt.server.stop, port, host };
}

/**
 * Default export for standalone `bun run src/index.ts`. Bun only evaluates
 * `.fetch` lazily when a request comes in, so the server infra only spins up
 * when this file is run as an entrypoint — not when imported by cc-best.
 */
let lazyApp: ReturnType<typeof createApp> | null = null;
function getStandaloneApp() {
  if (lazyApp) return lazyApp;
  const { rootDir, authToken } = resolveConfig();
  const storage = new TraceStorage({ rootDir });
  const blobStore = new BlobStore(path.join(rootDir, "blobs"));
  const collector = createTraceCollector({ storage, blobStore });
  lazyApp = createApp({ storage, blobStore, collector, authToken });
  return lazyApp;
}

const { port: defaultPort, host: defaultHost } = resolveConfig();
export default {
  port: defaultPort,
  hostname: defaultHost,
  fetch: (req: Request) => getStandaloneApp().fetch(req),
};
