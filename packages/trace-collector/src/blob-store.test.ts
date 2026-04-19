import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { BlobStore } from "./blob-store.js";

let rootDir: string;
let store: BlobStore;

beforeEach(async () => {
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "blob-store-"));
  store = new BlobStore(rootDir);
});

afterEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

function sha256(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

describe("BlobStore", () => {
  test("putSync returns sha256 hash of content", () => {
    const hash = store.putSync("hello world");
    expect(hash).toBe(sha256("hello world"));
  });

  test("putSync deduplicates identical content (same hash, single pending entry)", async () => {
    const h1 = store.putSync("same content");
    const h2 = store.putSync("same content");
    expect(h1).toBe(h2);

    await store.flushPending();
    const dir = path.join(rootDir, h1.slice(0, 2));
    const entries = await fs.readdir(dir);
    expect(entries).toEqual([`${h1}.txt`]);
  });

  test("flushPending writes buffered content under sharded directory", async () => {
    const hash = store.putSync("persist me");
    await store.flushPending();

    const filePath = path.join(rootDir, hash.slice(0, 2), `${hash}.txt`);
    const content = await fs.readFile(filePath, "utf8");
    expect(content).toBe("persist me");
  });

  test("get returns buffered content before flush", async () => {
    const hash = store.putSync("buffered");
    const content = await store.get(hash);
    expect(content).toBe("buffered");
  });

  test("get returns disk content after flush even from a fresh BlobStore", async () => {
    const hash = store.putSync("on disk");
    await store.flushPending();

    const fresh = new BlobStore(rootDir);
    expect(await fresh.get(hash)).toBe("on disk");
  });

  test("get returns null for unknown hash", async () => {
    expect(await store.get(sha256("does not exist"))).toBeNull();
  });

  test("has returns true after put (in-memory) and after flush (on disk)", async () => {
    const hash = store.putSync("present");
    expect(store.has(hash)).toBe(true);
    await store.flushPending();
    const fresh = new BlobStore(rootDir);
    expect(fresh.has(hash)).toBe(true);
  });

  test("has returns false for unknown hash", () => {
    expect(store.has(sha256("missing"))).toBe(false);
  });

  test("flushPending is idempotent (second flush is a no-op)", async () => {
    store.putSync("content");
    await store.flushPending();
    await store.flushPending();
  });
});
