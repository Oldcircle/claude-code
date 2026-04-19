import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { TraceStorage } from "./storage.js";
import type { TraceDetail } from "./types.js";

let rootDir: string;
let storage: TraceStorage;

beforeEach(async () => {
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "trace-storage-"));
  storage = new TraceStorage({ rootDir });
});

afterEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

function makeDetail(overrides: Partial<TraceDetail> = {}): TraceDetail {
  const startedAt = Date.parse("2026-04-14T10:00:00.000Z");
  return {
    schemaVersion: 1,
    traceId: "tr_a",
    runId: "run_a",
    sessionId: "sess_1",
    sessionKey: "sess_1",
    startedAt,
    endedAt: startedAt + 1000,
    durationMs: 1000,
    status: "completed",
    provider: "firstParty",
    model: "claude-sonnet-4-6",
    userMessage: "hello",
    finalReplyPreview: "hi",
    llmCalls: 1,
    toolCalls: 0,
    steps: [],
    warnings: [],
    ...overrides,
  };
}

describe("TraceStorage", () => {
  test("writes detail + appends index, then reads them back", async () => {
    const detail = makeDetail();
    await storage.writeTrace(detail);

    const loaded = await storage.getTrace("tr_a");
    expect(loaded?.traceId).toBe("tr_a");
    expect(loaded?.steps).toEqual([]);

    const listed = await storage.listTraces({});
    expect(listed.schemaVersion).toBe(1);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]?.traceId).toBe("tr_a");
    expect(listed.items[0]).not.toHaveProperty("steps");
  });

  test("returns null for unknown trace id", async () => {
    expect(await storage.getTrace("tr_unknown")).toBeNull();
  });

  test("rewriting the same trace id replaces the index entry (no duplicates)", async () => {
    await storage.writeTrace(makeDetail({ traceId: "tr_dup", userMessage: "v1" }));
    await storage.writeTrace(makeDetail({ traceId: "tr_dup", userMessage: "v2" }));

    const listed = await storage.listTraces({});
    const dups = listed.items.filter((i) => i.traceId === "tr_dup");
    expect(dups).toHaveLength(1);
    expect(dups[0]?.userMessage).toBe("v2");
  });

  test("lists newest first across multiple days", async () => {
    const day1 = Date.parse("2026-04-10T10:00:00.000Z");
    const day2 = Date.parse("2026-04-12T10:00:00.000Z");
    await storage.writeTrace(makeDetail({ traceId: "tr_old", startedAt: day1 }));
    await storage.writeTrace(makeDetail({ traceId: "tr_new", startedAt: day2 }));

    const listed = await storage.listTraces({});
    expect(listed.items.map((i) => i.traceId)).toEqual(["tr_new", "tr_old"]);
  });

  test("date filter narrows to one day's traces", async () => {
    await storage.writeTrace(
      makeDetail({ traceId: "tr_10", startedAt: Date.parse("2026-04-10T10:00:00.000Z") }),
    );
    await storage.writeTrace(
      makeDetail({ traceId: "tr_12", startedAt: Date.parse("2026-04-12T10:00:00.000Z") }),
    );

    const listed = await storage.listTraces({ date: "2026-04-12" });
    expect(listed.items.map((i) => i.traceId)).toEqual(["tr_12"]);
  });

  test("status filter only returns matching entries", async () => {
    await storage.writeTrace(makeDetail({ traceId: "tr_ok", status: "completed" }));
    await storage.writeTrace(makeDetail({ traceId: "tr_fail", status: "failed" }));

    const failed = await storage.listTraces({ status: "failed" });
    expect(failed.items.map((i) => i.traceId)).toEqual(["tr_fail"]);
  });

  test("query string matches across traceId, userMessage, and model", async () => {
    await storage.writeTrace(makeDetail({ traceId: "tr_needle", userMessage: "alpha" }));
    await storage.writeTrace(makeDetail({ traceId: "tr_other", userMessage: "beta" }));

    const byId = await storage.listTraces({ q: "needle" });
    expect(byId.items.map((i) => i.traceId)).toEqual(["tr_needle"]);

    const byMessage = await storage.listTraces({ q: "beta" });
    expect(byMessage.items.map((i) => i.traceId)).toEqual(["tr_other"]);
  });

  test("cursor paginates correctly and nextCursor is undefined at end", async () => {
    for (let i = 0; i < 5; i += 1) {
      await storage.writeTrace(
        makeDetail({
          traceId: `tr_${i}`,
          startedAt: Date.parse("2026-04-14T10:00:00.000Z") + i * 1000,
        }),
      );
    }

    const firstPage = await storage.listTraces({ limit: 2 });
    expect(firstPage.items).toHaveLength(2);
    expect(firstPage.nextCursor).toBeDefined();

    const secondPage = await storage.listTraces({
      limit: 2,
      cursor: firstPage.nextCursor,
    });
    expect(secondPage.items).toHaveLength(2);
    expect(secondPage.nextCursor).toBeDefined();

    const thirdPage = await storage.listTraces({
      limit: 2,
      cursor: secondPage.nextCursor,
    });
    expect(thirdPage.items).toHaveLength(1);
    expect(thirdPage.nextCursor).toBeUndefined();
  });
});
