/**
 * System prompt section classifier.
 *
 * Splits a stringified system prompt on top-level `# Header` lines, plus
 * recognizes Claude Code's memory blocks (CLAUDE.md / IDENTITY.md / etc).
 * Each segment is tagged with a category that matches trace-viewer's UI
 * palette (tooling / safety / skills / messaging / workspace / memory / system).
 *
 * This is a heuristic — section detection relies on header keywords. When in
 * doubt, it falls back to 'system'.
 */

import type { PromptSection, PromptSectionCategory } from "./types.js";

const CLAUDEMD_RE = /Contents of .*?\.md.*?:\n/;
const HEADER_RE = /^# (.+)$/gm;

/**
 * Split + classify a stringified system prompt into trace-viewer sections.
 *
 * When `putBlob` is provided, each section's verbatim body is stored via the
 * callback and a `sha256:...` ref is attached to the emitted section so the
 * frontend can fetch full content on demand. Without `putBlob`, sections have
 * no content handle — the viewer will render them but they won't be clickable.
 */
export function classifySystemPrompt(
  text: string,
  putBlob?: (content: string) => string | undefined,
): PromptSection[] {
  if (!text.trim()) return [];

  const sections: PromptSection[] = [];
  const segments = splitByHeaders(text);

  for (const seg of segments) {
    if (!seg.content.trim()) continue;
    const chars = seg.content.length;
    const { name, category } = categorize(seg.title, seg.content);
    const contentRef = putBlob?.(seg.content);
    sections.push(contentRef ? { name, chars, category, contentRef } : { name, chars, category });
  }

  return sections;
}

type RawSegment = { title: string; content: string };

function splitByHeaders(text: string): RawSegment[] {
  const headers: { title: string; start: number; end: number }[] = [];
  const re = new RegExp(HEADER_RE.source, "gm");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    headers.push({
      title: (m[1] ?? "").trim(),
      start: m.index,
      end: m.index + m[0].length,
    });
  }

  if (headers.length === 0) {
    return [{ title: "System Prompt", content: text }];
  }

  const segments: RawSegment[] = [];
  const preamble = text.slice(0, headers[0]?.start ?? 0).trim();
  if (preamble) segments.push({ title: "Preamble", content: preamble });

  for (let i = 0; i < headers.length; i += 1) {
    const h = headers[i];
    if (!h) continue;
    const nextStart = headers[i + 1]?.start ?? text.length;
    const content = text.slice(h.end, nextStart).trim();
    segments.push({ title: h.title, content });
  }

  return segments;
}

function categorize(
  title: string,
  content: string,
): { name: string; category: PromptSectionCategory } {
  if (CLAUDEMD_RE.test(content)) {
    return { name: title || "Workspace memory", category: "workspace" };
  }

  const t = title.toLowerCase();
  const c = content.slice(0, 400).toLowerCase();

  if (
    t.includes("tool") ||
    t.includes("function") ||
    c.includes("tool definition")
  ) {
    return { name: title, category: "tooling" };
  }
  if (
    t.includes("safety") ||
    t.includes("care") ||
    t.includes("security") ||
    c.includes("refuse") ||
    c.includes("authorized")
  ) {
    return { name: title, category: "safety" };
  }
  if (t.includes("skill")) {
    return { name: title, category: "skills" };
  }
  if (
    t.includes("tone") ||
    t.includes("style") ||
    t.includes("output") ||
    t.includes("format") ||
    t.includes("reply") ||
    t.includes("communication")
  ) {
    return { name: title, category: "messaging" };
  }
  if (t.includes("memory") || t.includes("claude.md") || t.includes("claude md")) {
    return { name: title, category: "memory" };
  }
  if (
    t.includes("workspace") ||
    t.includes("project") ||
    t.includes("repository")
  ) {
    return { name: title, category: "workspace" };
  }
  if (
    t.includes("environment") ||
    t.includes("system") ||
    t.includes("session") ||
    t.includes("task") ||
    t === "preamble"
  ) {
    return { name: title, category: "system" };
  }

  return { name: title, category: "system" };
}
