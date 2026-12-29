import { describe, expect, test } from "bun:test";
import {
  buildPrFixPrompt,
  PR_FIX_PROMPT_VERIFICATION_INSTRUCTION,
} from "../../src/spa/pages/pr-fix-prompt";

const PR = { owner: "acme", repo: "web", number: 133, headSha: "abc1234def5678" };

function expectPlainPrompt(prompt: string): string {
  expect(prompt.startsWith("```")).toBe(false);
  return prompt;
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
    const inner = expectPlainPrompt(prompt!);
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
    const inner = expectPlainPrompt(prompt!);
    expect(inner.indexOf("Snake class")).toBeLessThan(inner.indexOf("Nit alias"));
    expect(inner).toContain("(security)");
  });

  test("renders nested code fences verbatim without an outer hard-wrapped fence", () => {
    const body = "Nested:\n````\n```ts\nconst x = 1;\n```\n````";
    const prompt = buildPrFixPrompt({
      pr: PR,
      findings: [
        {
          severity: "must-fix",
          title: "Escape fenced block",
          file_path: "src/a.ts",
          line: 1,
          body,
        },
      ],
    });
    expect(prompt).not.toBeNull();
    expect(prompt!.startsWith("Fix prompt for acme/web#133")).toBe(true);
    expect(prompt).toContain(body);
    expectPlainPrompt(prompt!);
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

  test("maxChars drops tail items or trims body while keeping plain output and pairs intact", () => {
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
    const inner = expectPlainPrompt(bounded!);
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
    expectPlainPrompt(single!);
    expect(hasLoneSurrogate(single!)).toBe(false);
  });

  test("explicit all/markdown defaults equal omitted options and includeNit still works", () => {
    const findings = [
      { severity: "nit", title: "Nit item", file_path: "src/n.ts", line: 1 },
      { severity: "must-fix", title: "Must item", file_path: "src/a.ts", line: 10, body: "detail" },
      { severity: "may-fix", title: "May item", file_path: "src/c.ts", line: 30 },
    ];
    const implicit = buildPrFixPrompt({ pr: PR, findings });
    expect(buildPrFixPrompt({ pr: PR, findings, scope: "all", format: "markdown" })).toBe(implicit);
    expect(implicit).not.toContain("Nit item");
    expect(buildPrFixPrompt({ pr: PR, findings, includeNit: true, scope: "all" })).toContain("Nit item");
  });

  describe("scope and format matrix", () => {
    const rawFindings = [
      { severity: "may-fix", title: "May alpha", file_path: "src/c.ts", line: 30, body: "may body detail", finding_id: "sec-id-may", review_round: 7, rp: "internal-rp-token" },
      { severity: "nit", title: "Nit gamma", file_path: "src/n.ts", line: 2, body: "nit body detail", finding_id: "sec-id-nit" },
      { severity: "must-fix", title: "Must first", file_path: "src/a.ts", line: 10, body: "must body detail", finding_id: "sec-id-m1" },
      { severity: "should-fix", title: "Should beta", file_path: "src/b.ts", line_start: 5, line_end: 9, body: "should body detail", finding_id: "sec-id-s1" },
      { severity: "must-fix", title: "Must second", file_path: "src/d.ts", line: 40, body: "second must body", finding_id: "sec-id-m2" },
    ];
    const mustTitles = ["Must first", "Must second"];
    const scopeTitles = {
      all: [...mustTitles, "Should beta", "May alpha"],
      "must-fix": mustTitles,
      "should-fix": [...mustTitles, "Should beta"],
    } as const;
    const excludedByScope = {
      all: ["Nit gamma"],
      "must-fix": ["Should beta", "May alpha", "Nit gamma"],
      "should-fix": ["May alpha", "Nit gamma"],
    } as const;
    const scopes = ["all", "must-fix", "should-fix"] as const;
    const formats = ["markdown", "cursor", "codex", "checklist", "json"] as const;

    for (const scope of scopes) {
      for (const format of formats) {
        test(`${scope} x ${format} selects the scope set in stable order`, () => {
          const prompt = buildPrFixPrompt({ pr: PR, findings: rawFindings, scope, format });
          expect(prompt).not.toBeNull();
          const expected = scopeTitles[scope];
          const excluded = excludedByScope[scope];

          if (format === "markdown" || format === "cursor" || format === "codex") {
            const inner = expectPlainPrompt(prompt!);
            expect(inner).toContain("acme/web#133");
            expect(inner).toContain(PR_FIX_PROMPT_VERIFICATION_INSTRUCTION);
            for (const title of expected) expect(inner).toContain(title);
            for (const title of excluded) expect(inner).not.toContain(title);
            let prev = -1;
            for (const title of expected) {
              const pos = inner.indexOf(title);
              expect(pos).toBeGreaterThan(prev);
              prev = pos;
            }
          } else if (format === "checklist") {
            expect(prompt!.startsWith("```")).toBe(false);
            const lines = prompt!.split("\n");
            expect(lines).toHaveLength(expected.length);
            expect(lines.every((line) => line.startsWith("- [ ] "))).toBe(true);
            expected.forEach((title, i) => expect(lines[i]).toContain(title));
            for (const title of excluded) expect(prompt!).not.toContain(title);
            expect(prompt!).not.toContain("body detail");
            expect(lines[0]).toContain("`src/a.ts:10` (must-fix): Must first");
          } else {
            const parsed = JSON.parse(prompt!) as Record<string, unknown>;
            expect(Object.keys(parsed).sort()).toEqual(["findings", "head_sha", "pr"]);
            expect(parsed.pr).toBe(133);
            expect(parsed.head_sha).toBe(PR.headSha);
            expect(Array.isArray(parsed.findings)).toBe(true);
            const items = parsed.findings as Array<Record<string, unknown>>;
            expect(items.map((item) => item.title)).toEqual([...expected]);
            for (const item of items) {
              const keys = Object.keys(item);
              expect(keys.sort()).toEqual(
                ["body", "category", "file_path", "fix", "line_end", "line_start", "merge_class", "title"].sort(),
              );
            }
            expect(items[0]).toMatchObject({ merge_class: "must-fix", file_path: "src/a.ts", line_start: 10, body: "must body detail" });
            expect(prompt!).not.toContain("sec-id-");
            expect(prompt!).not.toContain("review_round");
            expect(prompt!).not.toContain("internal-rp-token");
            expect(prompt!).not.toContain('"finding_id"');
          }
        });
      }
    }

    test("checklist escapes multiline titles into one line and json caps body excerpts", () => {
      const longBody = `${"x".repeat(700)}TRAILING_SECRET_MARKER`;
      const prompt = buildPrFixPrompt({
        pr: PR,
        findings: [{ severity: "must-fix", title: "Line one\nLine two", file_path: "src/a.ts", line: 1, body: longBody }],
        scope: "all",
        format: "checklist",
      });
      expect(prompt).not.toBeNull();
      expect(prompt!.split("\n")).toHaveLength(1);

      const jsonPrompt = buildPrFixPrompt({
        pr: PR,
        findings: [{ severity: "must-fix", title: "Body cap", file_path: "src/a.ts", line: 1, body: longBody }],
        format: "json",
      })!;
      expect(jsonPrompt).toBe(buildPrFixPrompt({
        pr: PR,
        findings: [{ severity: "must-fix", title: "Body cap", file_path: "src/a.ts", line: 1, body: longBody }],
        format: "json",
      })!);
      const parsed = JSON.parse(jsonPrompt) as { findings: Array<{ body: string }> };
      expect(parsed.findings[0]!.body.length).toBeLessThanOrEqual(601);
      expect(jsonPrompt).not.toContain("TRAILING_SECRET_MARKER");
    });

    test("checklist and json respect maxChars budget and stay well-formed", () => {
      const many = Array.from({ length: 20 }, (_, i) => ({
        severity: i % 2 === 0 ? "must-fix" : "should-fix",
        title: `Budget item ${i} 🚀`,
        file_path: `src/file${i}.ts`,
        line: i + 1,
        body: `excerpt ${"🚀".repeat(200)}`,
      }));
      const checklist = buildPrFixPrompt({ pr: PR, findings: many, format: "checklist", maxChars: 400 })!;
      expect(checklist.length).toBeLessThanOrEqual(400);
      expect(checklist).toContain("Budget item 0");
      expect(checklist).not.toContain("Budget item 19");
      expect(hasLoneSurrogate(checklist)).toBe(false);

      const tinyChecklist = buildPrFixPrompt({
        pr: PR,
        findings: [{ severity: "must-fix", title: `Long 🚀 ${"🚀".repeat(100)}`, file_path: "src/a.ts", line: 1 }],
        format: "checklist",
        maxChars: 40,
      })!;
      expect(tinyChecklist.length).toBeLessThanOrEqual(40);
      expect(hasLoneSurrogate(tinyChecklist)).toBe(false);

      const json = buildPrFixPrompt({ pr: PR, findings: many, format: "json", maxChars: 800 })!;
      expect(json.length).toBeLessThanOrEqual(800);
      const parsed = JSON.parse(json) as { findings: Array<{ title: string }> };
      expect(parsed.findings.length).toBeGreaterThanOrEqual(1);
      expect(parsed.findings[0]!.title).toContain("Budget item 0");
      expect(parsed.findings.at(-1)!.title).not.toContain("Budget item 19");
      expect(hasLoneSurrogate(json)).toBe(false);
    });

    test("empty matching scope returns null for every format regardless of includeNit", () => {
      const shouldAndNit = [
        { severity: "should-fix", title: "Only should" },
        { severity: "may-fix", title: "Only may" },
        { severity: "nit", title: "Only nit" },
      ];
      for (const format of ["markdown", "checklist", "json"] as const) {
        expect(buildPrFixPrompt({ pr: PR, findings: shouldAndNit, scope: "must-fix", format })).toBeNull();
        expect(buildPrFixPrompt({ pr: PR, findings: shouldAndNit, scope: "must-fix", format, includeNit: true })).toBeNull();
        expect(buildPrFixPrompt({ pr: PR, findings: [shouldAndNit[1]!, shouldAndNit[2]!], scope: "should-fix", format })).toBeNull();
      }
    });
  });

  test("includes finding.fix in markdown/cursor/codex and pretty-printed JSON output", () => {
    const findings = [
      {
        severity: "must-fix",
        title: "Atomic claim",
        file_path: "src/db.ts",
        line: 9,
        body: "Race condition.",
        fix: "Use `INSERT ... ON CONFLICT DO NOTHING`.",
      },
    ];
    for (const format of ["markdown", "cursor", "codex"] as const) {
      const prompt = buildPrFixPrompt({ pr: PR, findings, format })!;
      expectPlainPrompt(prompt);
      expect(prompt).toContain("Fix: Use `INSERT ... ON CONFLICT DO NOTHING`.");
      expect(prompt).toContain(PR_FIX_PROMPT_VERIFICATION_INSTRUCTION);
    }
    const json = buildPrFixPrompt({ pr: PR, findings, format: "json" })!;
    expect(json).toContain('\n  "pr": 133,\n');
    expect(json).toContain('\n      "fix": "Use `INSERT ... ON CONFLICT DO NOTHING`."');
    expect(JSON.parse(json).findings[0].fix).toBe("Use `INSERT ... ON CONFLICT DO NOTHING`.");
  });
});
