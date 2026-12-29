import { describe, expect, test } from "bun:test";
import {
  GITHUB_COMMENT_MAX_CHARS,
  buildAgentFixPrompt,
  buildAgentFixPromptSection,
  type AgentFixPromptInput,
  type AgentFixPromptPr,
} from "../../src/pipeline/fix-prompt";
import type { ReviewFinding } from "../../src/review/schema";

const PR: AgentFixPromptPr = {
  owner: "acme",
  repo: "widgets",
  prNumber: 42,
  headSha: "0123456789abcdef0123456789abcdef01234567",
};

const VERIFICATION =
  "Fix the root cause of each item, add or update targeted regression tests, and run relevant checks without weakening existing assertions.";

const SECTION_OPEN = "<details><summary>📋 Fix prompt for AI coding agents (1 item)</summary>\n\n";
const SECTION_CLOSE = "\n\n</details>";

const finding = (
  mergeClass: ReviewFinding["mergeClass"],
  title: string,
  body: string,
  extra: Partial<ReviewFinding> = {},
): ReviewFinding => ({ mergeClass, title, body, ...extra });

const input = (
  findings: readonly ReviewFinding[],
  extra: Partial<AgentFixPromptInput> = {},
): AgentFixPromptInput => ({ pr: PR, findings, ...extra });

function parseFence(output: string): { fence: string; content: string } {
  const match = /^(`{3,})\n([\s\S]*)\n\1$/.exec(output);
  if (match === null) throw new Error("output is not a closed fenced code block");
  return { fence: match[1] ?? "", content: match[2] ?? "" };
}

describe("buildAgentFixPrompt inclusion and ordering", () => {
  test("returns null for zero findings", () => {
    expect(buildAgentFixPrompt(input([]))).toBeNull();
    expect(buildAgentFixPromptSection(input([]))).toBeNull();
  });

  test("returns null for nit-only findings unless includeNit is true", () => {
    const nits = [finding("nit", "Rename local", "Minor naming suggestion.")];
    expect(buildAgentFixPrompt(input(nits))).toBeNull();
    expect(buildAgentFixPromptSection(input(nits))).toBeNull();
    const withNit = buildAgentFixPrompt(input(nits, { includeNit: true }));
    expect(withNit).not.toBeNull();
    expect(withNit).toContain("[nit]");
    expect(withNit).toContain("Rename local");
  });

  test("orders must-fix -> should-fix -> may-fix -> nit with stable order inside each class", () => {
    const findings = [
      finding("may-fix", "May A", "body"),
      finding("should-fix", "Should A", "body"),
      finding("must-fix", "Must A", "body"),
      finding("may-fix", "May B", "body"),
      finding("must-fix", "Must B", "body"),
      finding("should-fix", "Should B", "body"),
      finding("nit", "Nit A", "body"),
    ];
    const output = buildAgentFixPrompt(input(findings, { includeNit: true }));
    expect(output).not.toBeNull();
    const order = ["Must A", "Must B", "Should A", "Should B", "May A", "May B", "Nit A"];
    let cursor = -1;
    for (const title of order) {
      const at = output!.indexOf(title);
      expect(at).toBeGreaterThan(cursor);
      cursor = at;
    }
    expect(output!.split(VERIFICATION).length - 1).toBe(1);

    const defaultOutput = buildAgentFixPrompt(input(findings));
    expect(defaultOutput).not.toBeNull();
    expect(defaultOutput).not.toContain("Nit A");
  });
});

describe("buildAgentFixPrompt item rendering", () => {
  test("formats file location variants", () => {
    const startOnly = buildAgentFixPrompt(
      input([finding("must-fix", "Start only", "body", { file_path: "src/a.ts", line_start: 10 })]),
    );
    expect(startOnly).toContain("src/a.ts:10");
    expect(startOnly).not.toContain("src/a.ts:10-");

    const range = buildAgentFixPrompt(
      input([finding("must-fix", "Range", "body", { file_path: "src/a.ts", line_start: 10, line_end: 20 })]),
    );
    expect(range).toContain("src/a.ts:10-20");

    const sameLine = buildAgentFixPrompt(
      input([finding("must-fix", "Same", "body", { file_path: "src/a.ts", line_start: 10, line_end: 10 })]),
    );
    expect(sameLine).toContain("src/a.ts:10");
    expect(sameLine).not.toContain("src/a.ts:10-10");

    const fileOnly = buildAgentFixPrompt(
      input([finding("must-fix", "File only", "body", { file_path: "src/a.ts" })]),
    );
    expect(fileOnly).toContain("src/a.ts");
    expect(fileOnly).not.toContain("src/a.ts:");

    for (const missing of [null, undefined, ""]) {
      const noPath = buildAgentFixPrompt(
        input([finding("must-fix", "No path", "body", { file_path: missing, line_start: 3, line_end: 4 })]),
      );
      expect(noPath).not.toBeNull();
      expect(noPath).not.toContain("null");
      expect(noPath).not.toContain("undefined");
      expect(noPath).not.toContain(":3");
      expect(noPath).toContain("[must-fix]");
    }
  });

  test("renders title, concise body excerpt and verification sentence once", () => {
    const longBody = "Evidence line. ".repeat(100);
    const output = buildAgentFixPrompt(
      input([finding("must-fix", "Null deref on retry", longBody, { file_path: "src/a.ts", line_start: 7 })]),
    );
    expect(output).not.toBeNull();
    expect(output).toContain("Null deref on retry");
    expect(output).toContain("Evidence line.");
    expect(output).toContain("…");
    expect(output).not.toContain(longBody);
    expect(output!.split(VERIFICATION).length - 1).toBe(1);
    const { fence, content } = parseFence(output!);
    expect(content.endsWith(VERIFICATION)).toBe(true);
    expect(fence.length).toBe(3);
  });

  test("wraps prompt in a single balanced details block", () => {
    const section = buildAgentFixPromptSection(
      input([finding("should-fix", "Wrap me", "Body text.", { file_path: "src/b.ts", line_start: 1 })]),
    );
    expect(section).not.toBeNull();
    expect(section!.startsWith(SECTION_OPEN)).toBe(true);
    expect(section!.endsWith(SECTION_CLOSE)).toBe(true);
    expect(section!.split("<details").length - 1).toBe(1);
    expect(section!.split("</details>").length - 1).toBe(1);
    const inner = section!.slice(SECTION_OPEN.length, section!.length - SECTION_CLOSE.length);
    const { fence, content } = parseFence(inner);
    expect(fence.length).toBe(3);
    expect(content).toContain("Wrap me");
    expect(content).toContain("acme/widgets#42");
    expect(content).toContain("(head 0123456)");
    expect(content).not.toContain(PR.headSha);
  });
});

describe("buildAgentFixPrompt sanitization", () => {
  test("redacts secret-shaped tokens and exact secrets from finding fields", () => {
    const shaped = "ghp_" + "abcdef1234567890";
    const exact = "opaque-secret-value-xyz";
    const output = buildAgentFixPrompt(
      input(
        [
          finding("must-fix", `Leak ${exact}`, `token=${shaped} and ${exact}`, {
            category: exact as ReviewFinding["category"],
            file_path: `src/${exact}.ts`,
          }),
        ],
        { secretValues: [exact] },
      ),
    );
    expect(output).not.toBeNull();
    expect(output).not.toContain(shaped);
    expect(output).not.toContain(exact);
    expect(output).toContain("[REDACTED]");
  });

  test("renders the 7-char head in the header while redacting finding text", () => {
    const output = buildAgentFixPrompt(input([finding("must-fix", "Hash leak", `leaked ${PR.headSha}`)]));
    expect(output).not.toBeNull();
    expect(output!.split("(head 0123456)").length - 1).toBe(1);
    expect(output).not.toContain(PR.headSha);
    expect(output).toContain("[REDACTED]");
  });

  test("strips Inspector markers from finding fields and PR metadata", () => {
    const reviewMarker = "<!-- mstar-inspector:review:v1 round=1 -->";
    const pubMarker = "<!-- mstar-inspector:publication:v1 publication=abc -->";
    const output = buildAgentFixPrompt(
      input(
        [
          finding("must-fix", `Title ${reviewMarker}`, `line\n${pubMarker}\nbody`, {
            category: "bug<!-- mstar-inspector:thread:v1 publication=x -->" as ReviewFinding["category"],
            file_path: "src/a.ts<!-- mstar-inspector:line-batch:v1 publication=y -->",
          }),
        ],
        { pr: { ...PR, owner: `acme${reviewMarker}` } },
      ),
    );
    expect(output).not.toBeNull();
    expect(output).not.toContain("mstar-inspector:");
    expect(output).toContain("acme/widgets#42");
  });
});

describe("buildAgentFixPrompt fence safety", () => {
  test("scales fence length for triple and quadruple backtick runs", () => {
    for (const [run, minFence] of [
      [3, 4],
      [4, 5],
    ] as const) {
      const ticks = "`".repeat(run);
      const body = `Example:\n${ticks}ts\nconst x = 1;\n${ticks}`;
      const output = buildAgentFixPrompt(input([finding("must-fix", "Fence", body)]));
      expect(output).not.toBeNull();
      const { fence, content } = parseFence(output!);
      expect(fence.length).toBeGreaterThanOrEqual(minFence);
      expect(content).toContain(ticks + "ts");
      expect(content).toContain(body);
    }
  });

  test("keeps the details wrapper balanced when a body contains closing tags", () => {
    const body = "text </details> more ``` code";
    const section = buildAgentFixPromptSection(input([finding("must-fix", "Tags", body)]));
    expect(section).not.toBeNull();
    expect(section!.startsWith(SECTION_OPEN)).toBe(true);
    expect(section!.endsWith(SECTION_CLOSE)).toBe(true);
    const inner = section!.slice(SECTION_OPEN.length, section!.length - SECTION_CLOSE.length);
    const { content } = parseFence(inner);
    expect(content).toContain(body);
  });
});

describe("buildAgentFixPrompt strict maxChars budget", () => {
  const three = [
    finding("must-fix", "Must item", "Must body.", { file_path: "src/a.ts", line_start: 1 }),
    finding("should-fix", "Should item", "Should body.", { file_path: "src/b.ts", line_start: 2 }),
    finding("may-fix", "May item", "May body.", { file_path: "src/c.ts", line_start: 3 }),
  ];

  test("drops the lowest-priority tail item first", () => {
    const two = buildAgentFixPrompt(input(three.slice(0, 2)));
    const all = buildAgentFixPrompt(input(three));
    expect(two).not.toBeNull();
    expect(all).not.toBeNull();
    expect(two!.length).toBeLessThan(all!.length);

    const fitted = buildAgentFixPrompt(input(three, { maxChars: two!.length }));
    expect(fitted).toBe(two);
    expect(fitted).not.toContain("May item");
    expect(fitted).toContain("Must item");
    expect(fitted).toContain("Should item");
  });

  test("truncates the remaining body excerpt cleanly when one item is over budget", () => {
    const body = "Detailed evidence. ".repeat(30);
    const single = finding("must-fix", "Long body item", body, { file_path: "src/a.ts", line_start: 4 });
    const full = buildAgentFixPrompt(input([single]));
    expect(full).not.toBeNull();
    const tight = full!.length - 120;
    const fitted = buildAgentFixPrompt(input([single], { maxChars: tight }));
    expect(fitted).not.toBeNull();
    expect(fitted!.length).toBeLessThanOrEqual(tight);
    expect(fitted).toContain("Long body item");
    expect(fitted).toContain("Detailed evidence.");
    expect(fitted).toContain("…");
    expect(fitted).not.toContain(body);
    expect(fitted!.split(VERIFICATION).length - 1).toBe(1);
    parseFence(fitted!);
  });

  test("returns null when the budget cannot fit even the minimal prompt", () => {
    const findings = [finding("must-fix", "Must item", "Must body.")];
    expect(buildAgentFixPrompt(input(findings, { maxChars: 0 }))).toBeNull();
    expect(buildAgentFixPrompt(input(findings, { maxChars: -10 }))).toBeNull();
    expect(buildAgentFixPromptSection(input(findings, { maxChars: 0 }))).toBeNull();
    expect(buildAgentFixPrompt(input(findings, { maxChars: 20 }))).toBeNull();
    expect(buildAgentFixPromptSection(input(findings, { maxChars: 20 }))).toBeNull();
  });

  test("section budget includes the details wrapper", () => {
    const findings = [finding("must-fix", "Must item", "Must body.")];
    const prompt = buildAgentFixPrompt(input(findings));
    expect(prompt).not.toBeNull();
    expect(buildAgentFixPromptSection(input(findings, { maxChars: prompt!.length + 5 }))).toBeNull();
    const section = buildAgentFixPromptSection(input(findings));
    expect(section).not.toBeNull();
    expect(section!.length).toBeLessThanOrEqual(GITHUB_COMMENT_MAX_CHARS);
  });

  test("section heading counts the promptable findings, singular and plural", () => {
    const one = buildAgentFixPromptSection(input([finding("must-fix", "One", "body")]));
    expect(one!.startsWith("<details><summary>📋 Fix prompt for AI coding agents (1 item)</summary>")).toBe(true);
    const three = buildAgentFixPromptSection(
      input([
        finding("must-fix", "One", "body"),
        finding("should-fix", "Two", "body"),
        finding("may-fix", "Three", "body"),
      ]),
    );
    expect(three!.startsWith("<details><summary>📋 Fix prompt for AI coding agents (3 items)</summary>")).toBe(true);
    expect(buildAgentFixPromptSection(input([finding("nit", "Only nit", "body")]))).toBeNull();
  });

  test("budget-trimmed section heading counts only the items actually retained", () => {
    const findings = [
      finding("must-fix", "Must item", "Must body.", { file_path: "src/a.ts", line_start: 1 }),
      finding("should-fix", "Should item", "Should body.", { file_path: "src/b.ts", line_start: 2 }),
      finding("may-fix", "May item", "May body.", { file_path: "src/c.ts", line_start: 3 }),
    ];
    const two = buildAgentFixPromptSection(
      input(findings.slice(0, 2), { maxChars: GITHUB_COMMENT_MAX_CHARS }),
    )!;
    // One char below the 2-item section fits only the leading must-fix item.
    const trimmed = buildAgentFixPromptSection(input(findings, { maxChars: two.length - 1 }));
    expect(trimmed).not.toBeNull();
    expect(trimmed!.length).toBeLessThanOrEqual(two.length - 1);
    expect(trimmed!.startsWith("<details><summary>📋 Fix prompt for AI coding agents (1 item)</summary>")).toBe(true);
    expect(trimmed).toContain("Must item");
    expect(trimmed).not.toContain("Should item");
    expect(trimmed).not.toContain("May item");
  });

  test("prefers finding.fix and strips legacy nested labels from finding.body", () => {
    const legacyBody = [
      "- **Evidence**: `src/a.ts:4` drops the error.",
      "- **Impact**: callers retry forever.",
      "- **Confidence**: HIGH",
      "- **Evidence tier**: direct",
      "- **Merge class**: must-fix",
      "- **Fix sketch**: old sketch fix.",
    ].join("\n");
    const withFix = buildAgentFixPrompt(
      input([
        finding("must-fix", "Legacy finding", legacyBody, {
          file_path: "src/a.ts",
          line_start: 4,
          fix: "Use the concise root-cause fix.",
        }),
      ]),
    );
    expect(withFix).not.toBeNull();
    expect(withFix!).toContain("Use the concise root-cause fix.");
    expect(withFix!).not.toContain("old sketch fix");
    expect(withFix!).not.toContain("**Fix sketch**");
    expect(withFix!).not.toContain("Confidence");
    expect(withFix!).not.toContain("Evidence tier");
    expect(withFix!).not.toContain("**Evidence**");
    expect(withFix!).not.toContain("**Impact**");

    const withoutFix = buildAgentFixPrompt(input([finding("must-fix", "Legacy finding", legacyBody)]));
    expect(withoutFix!).toContain("old sketch fix");
    expect(withoutFix!).not.toContain("**Fix sketch**");
  });

  test("never exceeds maxChars or emits unclosed fences or details across tight budgets", () => {
    const findings = [
      finding("must-fix", "Must item", "Must body ".repeat(20), { file_path: "src/a.ts", line_start: 1, line_end: 9 }),
      finding("should-fix", "Should item", "Should body with ```ticks```"),
      finding("may-fix", "May item", "May body"),
    ];
    const full = buildAgentFixPrompt(input(findings))!;
    const budgets = [1, 20, 60, 120, 200, 300, 450, 600, 900, 1400, full.length - 1, full.length, full.length + 50];
    for (const maxChars of budgets) {
      for (const result of [
        buildAgentFixPrompt(input(findings, { maxChars })),
        buildAgentFixPromptSection(input(findings, { maxChars })),
      ]) {
        if (result === null) continue;
        expect(result.length).toBeLessThanOrEqual(maxChars);
        if (result.startsWith("<details><summary>📋 Fix prompt for AI coding agents (")) {
          expect(result.endsWith(SECTION_CLOSE)).toBe(true);
          expect(result.split("<details").length - 1).toBe(1);
          expect(result.split("</details>").length - 1).toBe(1);
          const openEnd = result.indexOf("</summary>\n\n") + "</summary>\n\n".length;
          parseFence(result.slice(openEnd, result.length - SECTION_CLOSE.length));
        } else {
          parseFence(result);
        }
      }
    }
  });
});

describe("buildAgentFixPrompt surrogate-pair safety", () => {
  const LONE_HIGH = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;
  const LONE_LOW = /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  function assertWellFormedUtf8(text: string): void {
    expect(LONE_HIGH.test(text)).toBe(false);
    expect(LONE_LOW.test(text)).toBe(false);
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(new TextEncoder().encode(text));
    expect(decoded).toBe(text);
  }

  test("does not split an emoji straddling the fixed excerpt boundary", () => {
    const body = `${"x".repeat(598)}😀${"y".repeat(50)}`;
    const item = finding("must-fix", "Emoji cut", body);

    const prompt = buildAgentFixPrompt(input([item]));
    expect(prompt).not.toBeNull();
    assertWellFormedUtf8(prompt!);
    expect(prompt!).toContain(`${"x".repeat(598)}…`);
    expect(prompt!).not.toContain("😀");

    const section = buildAgentFixPromptSection(input([item]));
    expect(section).not.toBeNull();
    assertWellFormedUtf8(section!);
    expect(section!).toContain(`${"x".repeat(598)}…`);
    expect(section!).not.toContain("😀");
  });

  test("does not split surrogate pairs across binary-searched budget cuts", () => {
    const body = "😀".repeat(350);
    const item = finding("must-fix", "Emoji budget", body);
    const full = buildAgentFixPrompt(input([item]));
    expect(full).not.toBeNull();
    assertWellFormedUtf8(full!);

    for (let maxChars = 200; maxChars <= full!.length; maxChars += 1) {
      const prompt = buildAgentFixPrompt(input([item], { maxChars }));
      if (prompt === null) continue;
      expect(prompt.length).toBeLessThanOrEqual(maxChars);
      assertWellFormedUtf8(prompt);
      const lines = parseFence(prompt).content.split("\n");
      if (lines.length === 6) expect(lines[3]!.endsWith("…")).toBe(true);
    }
  });
});

describe("buildAgentFixPrompt determinism", () => {
  test("identical input produces byte-identical output", () => {
    const findings = [
      finding("may-fix", "May", "body ```x```", { file_path: "src/c.ts" }),
      finding("must-fix", "Must", "body", { file_path: "src/a.ts", line_start: 3, line_end: 8 }),
      finding("should-fix", "Should", "body", { category: "perf" }),
    ];
    const context = { includeNit: true, secretValues: ["s3cret-value"] };
    const promptA = buildAgentFixPrompt(input(findings, context));
    const promptB = buildAgentFixPrompt(input(findings, context));
    expect(promptA).not.toBeNull();
    expect(promptA).toBe(promptB);
    const sectionA = buildAgentFixPromptSection(input(findings, context));
    const sectionB = buildAgentFixPromptSection(input(findings, context));
    expect(sectionA).not.toBeNull();
    expect(sectionA).toBe(sectionB);
  });

  test("does not mutate the input findings array", () => {
    const findings = [finding("may-fix", "May", "body"), finding("must-fix", "Must", "body")];
    const snapshot = findings.map((f) => f.title);
    buildAgentFixPrompt(input(findings));
    expect(findings.map((f) => f.title)).toEqual(snapshot);
  });
});
