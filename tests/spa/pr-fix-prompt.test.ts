import { describe, expect, test } from "bun:test";
import {
  buildPrFixPrompt,
  PR_FIX_PROMPT_VERIFICATION_INSTRUCTION,
} from "../../src/spa/pages/pr-fix-prompt";

const PR = { owner: "acme", repo: "web", number: 133, headSha: "abc1234def5678" };

function longestBacktickRun(text: string): number {
  let maxRun = 0;
  let run = 0;
  for (const ch of text) {
    if (ch === "`") {
      run += 1;
      if (run > maxRun) maxRun = run;
    } else run = 0;
  }
  return maxRun;
}

function expectValidFence(prompt: string): string {
  const lines = prompt.split("\n");
  const fence = lines[0] ?? "";
  expect(fence).toMatch(/^`{3,}$/);
  expect(lines[lines.length - 1]).toBe(fence);
  const inner = lines.slice(1, -1).join("\n");
  expect(longestBacktickRun(inner)).toBeLessThan(fence.length);
  return inner;
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("buildPrFixPrompt", () => {
  test("orders must-fix -> should-fix -> may-fix stably and excludes nit by default", () => {
    const prompt = buildPrFixPrompt({
      pr: PR,
      findings: [
        { severity: "may-fix", title: "May item", file_path: "src/c.ts", line: 30, body: "c body" },
        { severity: "nit", title: "Nit item", file_path: "src/n.ts", line: 1, body: "nit body" },
        { severity: "must-fix", title: "First must", file_path: "src/a.ts", line: 10, body: "a body" },
        { severity: "should-fix", title: "Should item", file_path: "src/b.ts", line: 20, body: "b body" },
        { severity: "must-fix", title: "Second must", file_path: "src/d.ts", line_start: 5, line_end: 8, body: "d body" },
      ],
    });
    expect(prompt).not.toBeNull();
    const inner = expectValidFence(prompt!);
    const order = [
      inner.indexOf("First must"),
      inner.indexOf("Second must"),
      inner.indexOf("Should item"),
      inner.indexOf("May item"),
    ];
    expect(order.every((pos) => pos >= 0)).toBe(true);
    expect([...order]).toEqual([...order].sort((a, b) => a - b));
    expect(inner).not.toContain("Nit item");
    expect(inner).toContain("src/d.ts:5-8");
    expect(inner).toContain("src/a.ts:10");
    expect(inner).toContain(PR_FIX_PROMPT_VERIFICATION_INSTRUCTION);
    expect(inner).toContain("acme/web#133");
    expect(inner).toContain("abc1234def5678");
  });

  test("honours merge_class / mergeClass aliases and optional includeNit", () => {
    const prompt = buildPrFixPrompt({
      pr: PR,
      includeNit: true,
      findings: [
        { mergeClass: "nit", title: "Nit alias", file_path: "", line: null },
        { merge_class: "must-fix", category: "security", title: "Snake class", file_path: "src/a.ts", line: 3 },
      ],
    });
    expect(prompt).not.toBeNull();
    const inner = expectValidFence(prompt!);
    expect(inner.indexOf("Snake class")).toBeLessThan(inner.indexOf("Nit alias"));
    expect(inner).toContain("(security)");
  });

  test("computes a dynamic fence above nested backtick runs", () => {
    const prompt = buildPrFixPrompt({
      pr: PR,
      findings: [
        {
          severity: "must-fix",
          title: "Escape fenced block",
          file_path: "src/a.ts",
          line: 1,
          body: "Nested:\n````\n```ts\nconst x = 1;\n```\n````",
        },
      ],
    });
    expect(prompt).not.toBeNull();
    const fence = prompt!.split("\n")[0]!;
    expect(fence.length).toBe(5);
    expectValidFence(prompt!);
  });

  test("returns null when there are zero actionable findings", () => {
    expect(buildPrFixPrompt({ pr: PR, findings: [] })).toBeNull();
    expect(
      buildPrFixPrompt({
        pr: PR,
        findings: [{ severity: "nit", title: "Only nit", body: "nothing important" }],
      }),
    ).toBeNull();
    expect(buildPrFixPrompt({ pr: PR, maxChars: 0, findings: [{ severity: "must-fix", title: "x" }] })).toBeNull();
  });

  test("maxChars drops tail items or trims body while keeping fence valid and pairs intact", () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      severity: i === 0 ? "must-fix" : "should-fix",
      title: `Finding ${i}`,
      file_path: `src/file${i}.ts`,
      line: i + 1,
      body: `🚀 excerpt with nested fence \`\`\` and detail ${"🚀".repeat(300)}`,
    }));
    const full = buildPrFixPrompt({ pr: PR, findings: many })!;
    expect(full.length).toBeGreaterThan(4000);

    const bounded = buildPrFixPrompt({ pr: PR, maxChars: 1800, findings: many });
    expect(bounded).not.toBeNull();
    expect(bounded!.length).toBeLessThanOrEqual(1800);
    const inner = expectValidFence(bounded!);
    expect(inner).toContain("Finding 0");
    expect(inner).not.toContain("Finding 7");
    expect(inner).toContain(PR_FIX_PROMPT_VERIFICATION_INSTRUCTION);
    expect(hasLoneSurrogate(bounded!)).toBe(false);

    const single = buildPrFixPrompt({
      pr: PR,
      maxChars: 520,
      findings: [{ severity: "must-fix", title: "Huge body", body: "🚀".repeat(500) }],
    });
    expect(single).not.toBeNull();
    expect(single!.length).toBeLessThanOrEqual(520);
    expectValidFence(single!);
    expect(hasLoneSurrogate(single!)).toBe(false);
  });
});
