import { describe, expect, test } from "bun:test";
import { classifySystemPrompt } from "./promptClassifier.js";
import type { PromptSectionCategory } from "./types.js";

function categoryOf(
  text: string,
  title: string,
): PromptSectionCategory | undefined {
  return classifySystemPrompt(text).find((s) => s.name === title)?.category;
}

describe("classifySystemPrompt", () => {
  test("returns empty array for blank input", () => {
    expect(classifySystemPrompt("")).toEqual([]);
    expect(classifySystemPrompt("   \n\n  ")).toEqual([]);
  });

  test("wraps a single-block prompt as 'System Prompt'", () => {
    const result = classifySystemPrompt("You are a helpful assistant.");
    expect(result).toHaveLength(1);
    expect(result[0]?.name).toBe("System Prompt");
  });

  test("splits on top-level `# Section` headers", () => {
    const text = `# Tools
tool1, tool2
# Safety
never do X`;
    const sections = classifySystemPrompt(text);
    expect(sections.map((s) => s.name)).toEqual(["Tools", "Safety"]);
  });

  test("assigns preamble before first header", () => {
    const text = `You are helpful.

# Tools
do stuff`;
    const sections = classifySystemPrompt(text);
    expect(sections[0]?.name).toBe("Preamble");
    expect(sections[0]?.category).toBe("system");
  });

  test("categorizes Claude Code headers realistically", () => {
    const text = `# Using your tools
Here are your tools.

# Executing actions with care
Be safe.

# Tone and style
Be terse.

# auto memory
Files loaded.

# Environment
cwd: /tmp

# Session-specific guidance
Do not break.`;
    expect(categoryOf(text, "Using your tools")).toBe("tooling");
    expect(categoryOf(text, "Executing actions with care")).toBe("safety");
    expect(categoryOf(text, "Tone and style")).toBe("messaging");
    expect(categoryOf(text, "auto memory")).toBe("memory");
    expect(categoryOf(text, "Environment")).toBe("system");
    expect(categoryOf(text, "Session-specific guidance")).toBe("system");
  });

  test("flags CLAUDE.md content as workspace regardless of header", () => {
    const text = `# claudeMd
Contents of /home/user/project/CLAUDE.md (project instructions, checked into the codebase):

You are working on a Python project.`;
    const sections = classifySystemPrompt(text);
    expect(sections[0]?.category).toBe("workspace");
  });

  test("char counts reflect section body only (not the header line)", () => {
    const body = "abcdef";
    const text = `# Tools\n${body}`;
    const sections = classifySystemPrompt(text);
    expect(sections[0]?.chars).toBe(body.length);
  });

  test("skip fields marked as 'skill' → skills category", () => {
    const text = `# Available skills
- pdf
- teach-me`;
    expect(categoryOf(text, "Available skills")).toBe("skills");
  });

  test("unknown headers fall back to 'system'", () => {
    const text = `# Something weird and undefined
body`;
    expect(categoryOf(text, "Something weird and undefined")).toBe("system");
  });
});
