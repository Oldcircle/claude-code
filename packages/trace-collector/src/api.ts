import { Hono } from "hono";
import { cors } from "hono/cors";
import type { BlobStore } from "./blob-store.js";
import type { TraceCollector } from "./collector.js";
import type { TraceStorage } from "./storage.js";
import type {
  TraceHealthResponse,
  TraceListQuery,
  TraceStatus,
} from "./types.js";

type CreateHandlerParams = {
  storage: TraceStorage;
  blobStore?: BlobStore;
  collector: TraceCollector;
  authToken?: string;
};

const VALID_STATUSES: TraceStatus[] = [
  "draft",
  "running",
  "completed",
  "failed",
  "timed_out",
];

export function createApp(params: CreateHandlerParams): Hono {
  const app = new Hono();

  app.use("*", cors({ origin: "*", allowMethods: ["GET"], allowHeaders: ["Authorization"] }));

  if (params.authToken) {
    app.use("*", async (c, next) => {
      const header = c.req.header("authorization");
      if (header !== `Bearer ${params.authToken}`) {
        return c.json({ error: "unauthorized" }, 401);
      }
      return next();
    });
  }

  // Mount the same route tree under both root and /plugins/trace-viewer so
  // the unmodified Oldcircle/trace-viewer frontend (which hardcodes the
  // /plugins/trace-viewer prefix for OpenClaw compatibility) can connect.
  const routes = new Hono();

  routes.get("/health", (c) => {
    const body: TraceHealthResponse = {
      ok: true,
      schemaVersion: 1,
      activeTraces: params.collector.activeCount,
    };
    return c.json(body);
  });

  routes.get("/traces", async (c) => {
    const query = parseListQuery(c.req.query());
    const result = await params.storage.listTraces(query);
    return c.json(result);
  });

  routes.get("/traces/:id", async (c) => {
    const id = c.req.param("id");
    const detail = await params.storage.getTrace(id);
    if (!detail) return c.json({ error: "not_found" }, 404);
    return c.json(detail);
  });

  routes.get("/blobs/:sha", async (c) => {
    if (!params.blobStore) return c.json({ error: "blob_store_disabled" }, 503);
    const sha = c.req.param("sha").replace(/^sha256:/, "");
    const content = await params.blobStore.get(sha);
    if (content == null) return c.json({ error: "not_found" }, 404);
    return c.text(content);
  });

  app.route("/", routes);
  app.route("/plugins/trace-viewer", routes);

  return app;
}

function parseListQuery(raw: Record<string, string>): TraceListQuery {
  const query: TraceListQuery = {};
  if (raw.date) query.date = raw.date;
  if (raw.sessionKey) query.sessionKey = raw.sessionKey;
  if (raw.status && (VALID_STATUSES as string[]).includes(raw.status)) {
    query.status = raw.status as TraceStatus;
  }
  if (raw.q) query.q = raw.q;
  if (raw.limit) {
    const n = Number(raw.limit);
    if (Number.isFinite(n)) query.limit = n;
  }
  if (raw.cursor) query.cursor = raw.cursor;
  return query;
}
