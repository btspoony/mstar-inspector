import { describe, expect, spyOn, test } from "bun:test";
import {
  PRIOR_FINDINGS_MAX_ITEMS,
  PRIOR_FINDING_NOTE_MAX_CHARS,
  PRIOR_FINDING_TITLE_MAX_CHARS,
  type PriorFinding,
} from "../../packages/shared/src/prior-findings-wire";
import { listPriorFindingsForPrompt } from "../../src/store/prior-findings";
import { createMigratedTestD1, seedBot, seedTarget, type TestD1 } from "./helpers";

const NOW = "2026-01-01T00:00:00.000Z";
const SHA = "a".repeat(40);

const SCOPE = {
  workspaceId: "default",
  targetId: "target-pf",
  owner: "acme",
  repo: "widgets",
  prNumber: 42,
};

function seedFixture() {
  const db = createMigratedTestD1();
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_at) VALUES ('ws-other', 'ws-other', 'Other', ?)",
    )
    .run(NOW);
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_at, deleted_at) VALUES ('ws-deleted', 'ws-deleted', 'Deleted', ?, ?)",
    )
    .run(NOW, NOW);
  seedBot(db, "app-pf", 9701, { workspaceId: "default" });
  seedBot(db, "app-other", 9702, { workspaceId: "ws-other" });
  seedBot(db, "app-deleted", 9703, { workspaceId: "ws-deleted" });
  seedTarget(db, "app-pf", {
    id: "target-pf",
    workspaceId: "default",
    repoOwner: "acme",
    repoName: "widgets",
    repoId: 1001,
  });
  seedTarget(db, "app-pf", {
    id: "target-other",
    workspaceId: "default",
    repoOwner: "acme",
    repoName: "widgets",
    repoId: 1002,
  });
  seedTarget(db, "app-pf", {
    id: "target-deleted",
    workspaceId: "default",
    repoOwner: "acme",
    repoName: "widgets",
    repoId: 1003,
  });
  seedTarget(db, "app-other", {
    id: "target-ws-other",
    workspaceId: "ws-other",
    repoOwner: "other",
    repoName: "repo",
    repoId: 1004,
  });
  seedTarget(db, "app-deleted", {
    id: "target-ws-deleted",
    workspaceId: "ws-deleted",
    repoOwner: "acme",
    repoName: "widgets",
    repoId: 1005,
  });
  db.raw.prepare("UPDATE review_targets SET deleted_at = ? WHERE id = 'target-deleted'").run(NOW);
  insertPublication(db, "pub-pf", "app-pf", "acme", "widgets", 42);
  insertPublication(db, "pub-other", "app-other", "other", "repo", 7);
  insertPublication(db, "pub-deleted", "app-deleted", "acme", "widgets", 42);
  return { db };
}

function insertPublication(
  db: TestD1,
  id: string,
  appId: string,
  owner: string,
  repo: string,
  prNumber: number,
): void {
  db.raw
    .prepare(
      `INSERT INTO review_publications
         (id, app_id, installation_id, owner, repo, pr_number, head_sha, kind, phase,
          payload_json, created_ms, updated_ms)
       VALUES (?, ?, 123, ?, ?, ?, ?, 'review', 'confirmed', '{"version":1,"round":1}', 1000, 1000)`,
    )
    .run(id, appId, owner, repo, prNumber, SHA);
}

type FindingSeed = {
  id: string;
  appId?: string;
  targetId?: string;
  publicationId?: string;
  owner?: string;
  repo?: string;
  prNumber?: number;
  state?: "open" | "addressed" | "dismissed";
  updatedMs?: number;
  originalJson?: string;
  original?: Record<string, unknown>;
};

function addFinding(db: TestD1, seed: FindingSeed): string {
  const original = seed.original ?? {
    title: `Finding ${seed.id}`,
    body: "RAW-BODY-SENTINEL",
    filePath: "src/handler.ts",
    lineStart: 10,
    lineEnd: 14,
    mergeClass: "should-fix",
    category: "correctness",
    fingerprintHint: null,
  };
  const publicationId = seed.publicationId ?? "pub-pf";
  const updatedMs = seed.updatedMs ?? 1000;
  db.raw
    .prepare(
      `INSERT INTO review_findings
         (id, app_id, installation_id, owner, repo, pr_number, finding_id, original_json,
          first_publication_id, last_publication_id, first_seen_sha, last_seen_sha,
          first_seen_round, last_seen_round, state, created_ms, updated_ms, target_id)
       VALUES (?, ?, 123, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, 1000, ?, ?)`,
    )
    .run(
      seed.id,
      seed.appId ?? "app-pf",
      seed.owner ?? "acme",
      seed.repo ?? "widgets",
      seed.prNumber ?? 42,
      `finding-${seed.id}`,
      seed.originalJson ?? JSON.stringify(original),
      publicationId,
      publicationId,
      SHA,
      SHA,
      seed.state ?? "open",
      updatedMs,
      seed.targetId ?? "target-pf",
    );
  return seed.id;
}

function addFeedback(
  db: TestD1,
  seed: {
    id: string;
    reviewFindingId: string;
    signal: string;
    note?: string | null;
    workspaceId?: string;
    targetId?: string;
    owner?: string;
    repo?: string;
    prNumber?: number;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO finding_feedback
         (id, workspace_id, target_id, review_finding_id, owner, repo, pr_number, finding_id,
          signal, note, created_by, created_at, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'alice', ?, 'alice', ?)`,
    )
    .run(
      seed.id,
      seed.workspaceId ?? "default",
      seed.targetId ?? "target-pf",
      seed.reviewFindingId,
      seed.owner ?? "acme",
      seed.repo ?? "widgets",
      seed.prNumber ?? 42,
      `finding-${seed.reviewFindingId}`,
      seed.signal,
      seed.note ?? null,
      NOW,
      NOW,
    );
}

function titles(findings: PriorFinding[]): string[] {
  return findings.map((finding) => finding.title);
}

describe("listPriorFindingsForPrompt", () => {
  test("includes open, dismissed, and addressed-with-negative-feedback findings and maps compact fields", async () => {
    const { db } = seedFixture();
    addFinding(db, {
      id: "rf-open",
      updatedMs: 1000,
      original: {
        title: "Open finding",
        body: "BODY-OPEN-SENTINEL",
        filePath: "src/a.ts",
        lineStart: 3,
        lineEnd: 4,
        mergeClass: "must-fix",
        category: "logic",
        fingerprintHint: null,
      },
    });
    addFinding(db, { id: "rf-dismissed", state: "dismissed", updatedMs: 2000 });
    addFinding(db, { id: "rf-addressed", state: "addressed", updatedMs: 3000 });
    addFinding(db, { id: "rf-addressed-neg", state: "addressed", updatedMs: 4000 });
    addFeedback(db, {
      id: "fb-addressed-neg",
      reviewFindingId: "rf-addressed-neg",
      signal: "false_positive",
      note: "Caller already guards this path.",
    });
    addFinding(db, { id: "rf-open-helpful", updatedMs: 5000 });
    addFeedback(db, {
      id: "fb-helpful",
      reviewFindingId: "rf-open-helpful",
      signal: "helpful",
      note: "Nice catch",
    });

    const findings = await listPriorFindingsForPrompt(db, SCOPE);
    expect(titles(findings)).toEqual([
      "Finding rf-addressed-neg",
      "Finding rf-dismissed",
      "Finding rf-open-helpful",
      "Open finding",
    ]);

    const open = findings[3]!;
    expect(open).toEqual({
      state: "open",
      title: "Open finding",
      filePath: "src/a.ts",
      lineStart: 3,
      lineEnd: 4,
      mergeClass: "must-fix",
      category: "logic",
    });
    expect(Object.prototype.hasOwnProperty.call(open, "body")).toBe(false);
    expect(JSON.stringify(findings)).not.toContain("BODY-OPEN-SENTINEL");

    const addressed = findings[0]!;
    expect(addressed.state).toBe("dismissed");
    expect(addressed.feedbackSignal).toBe("false_positive");
    expect(addressed.feedbackNote).toBe("Caller already guards this path.");

    const helpful = findings[2]!;
    expect(helpful.feedbackSignal).toBeUndefined();
    expect(helpful.feedbackNote).toBeUndefined();
  });

  test("orders negative feedback above dismissed above open, newest first with a deterministic id tie-break", async () => {
    const { db } = seedFixture();
    addFinding(db, { id: "a-open-new", original: { title: "open-new" }, updatedMs: 5000 });
    addFinding(db, { id: "b-open-old", original: { title: "open-old" }, updatedMs: 4000 });
    addFinding(db, {
      id: "c-dismissed",
      original: { title: "dismissed" },
      state: "dismissed",
      updatedMs: 6000,
    });
    addFinding(db, {
      id: "d-neg-tie-a",
      original: { title: "neg-a" },
      updatedMs: 2000,
    });
    addFinding(db, {
      id: "d-neg-tie-b",
      original: { title: "neg-b" },
      updatedMs: 2000,
    });
    addFeedback(db, {
      id: "fb-tie-a",
      reviewFindingId: "d-neg-tie-a",
      signal: "intentional",
    });
    addFeedback(db, {
      id: "fb-tie-b",
      reviewFindingId: "d-neg-tie-b",
      signal: "noisy_style",
    });
    addFinding(db, {
      id: "e-neg-older",
      original: { title: "neg-older" },
      state: "dismissed",
      updatedMs: 1000,
    });
    addFeedback(db, {
      id: "fb-older",
      reviewFindingId: "e-neg-older",
      signal: "false_positive",
    });

    const findings = await listPriorFindingsForPrompt(db, SCOPE);
    expect(titles(findings)).toEqual([
      "neg-a",
      "neg-b",
      "neg-older",
      "dismissed",
      "open-new",
      "open-old",
    ]);
    const second = await listPriorFindingsForPrompt(db, SCOPE);
    expect(second).toEqual(findings);
  });

  test("isolates tenants, deleted workspaces/targets, other targets, repos, and PRs", async () => {
    const { db } = seedFixture();
    addFinding(db, { id: "rf-main", original: { title: "In scope" } });
    addFinding(db, {
      id: "rf-other-target",
      targetId: "target-other",
      original: { title: "Other target" },
    });
    addFinding(db, {
      id: "rf-deleted-target",
      targetId: "target-deleted",
      original: { title: "Deleted target" },
    });
    addFinding(db, {
      id: "rf-other-ws",
      appId: "app-other",
      targetId: "target-ws-other",
      publicationId: "pub-other",
      owner: "other",
      repo: "repo",
      prNumber: 7,
      original: { title: "Other workspace" },
    });
    addFinding(db, {
      id: "rf-deleted-ws",
      appId: "app-deleted",
      targetId: "target-ws-deleted",
      publicationId: "pub-deleted",
      original: { title: "Deleted workspace" },
    });
    addFinding(db, {
      id: "rf-other-repo",
      repo: "widgets-fork",
      original: { title: "Other repo" },
    });
    addFinding(db, {
      id: "rf-other-pr",
      prNumber: 43,
      original: { title: "Other PR" },
    });
    addFinding(db, {
      id: "rf-other-owner",
      owner: "acmecorp",
      original: { title: "Other owner" },
    });

    expect(titles(await listPriorFindingsForPrompt(db, SCOPE))).toEqual(["In scope"]);
    expect(
      titles(await listPriorFindingsForPrompt(db, { ...SCOPE, targetId: "target-other" })),
    ).toEqual(["Other target"]);
    expect(
      await listPriorFindingsForPrompt(db, { ...SCOPE, targetId: "target-deleted" }),
    ).toEqual([]);
    expect(
      await listPriorFindingsForPrompt(db, { ...SCOPE, targetId: "target-ws-other" }),
    ).toEqual([]);
    expect(
      await listPriorFindingsForPrompt(db, {
        workspaceId: "ws-deleted",
        targetId: "target-ws-deleted",
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
      }),
    ).toEqual([]);
  });

  test("matches owner and repo case-insensitively", async () => {
    const { db } = seedFixture();
    addFinding(db, {
      id: "rf-case",
      owner: "ACME",
      repo: "Widgets",
      original: { title: "Case insensitive" },
    });

    expect(titles(await listPriorFindingsForPrompt(db, SCOPE))).toEqual(["Case insensitive"]);
    expect(
      titles(await listPriorFindingsForPrompt(db, { ...SCOPE, owner: "AcMe", repo: "WIDGETS" })),
    ).toEqual(["Case insensitive"]);
  });

  test("defaults and clamps limit to PRIOR_FINDINGS_MAX_ITEMS", async () => {
    const { db } = seedFixture();
    const total = PRIOR_FINDINGS_MAX_ITEMS + 5;
    for (let index = 0; index < total; index += 1) {
      addFinding(db, {
        id: `rf-${String(index).padStart(2, "0")}`,
        original: { title: `Finding ${index}` },
        updatedMs: 1000 + index,
      });
    }

    const defaulted = await listPriorFindingsForPrompt(db, SCOPE);
    expect(defaulted).toHaveLength(PRIOR_FINDINGS_MAX_ITEMS);
    expect(defaulted[0]?.title).toBe(`Finding ${total - 1}`);
    expect(defaulted[defaulted.length - 1]?.title).toBe("Finding 5");

    const limited = await listPriorFindingsForPrompt(db, { ...SCOPE, limit: 3 });
    expect(titles(limited)).toEqual([`Finding ${total - 1}`, `Finding ${total - 2}`, `Finding ${total - 3}`]);

    const clamped = await listPriorFindingsForPrompt(db, { ...SCOPE, limit: 1000 });
    expect(titles(clamped)).toEqual(titles(defaulted));
  });

  test("parses original_json defensively, caps long title/note, and omits unusable rows", async () => {
    const { db } = seedFixture();
    addFinding(db, {
      id: "rf-long",
      updatedMs: 2000,
      original: {
        title: "T".repeat(300),
        body: "SECRET-BODY-CONTENT",
        filePath: "  src/long.ts  ",
        lineStart: 2,
        lineEnd: 9,
        mergeClass: "nit",
        category: "style",
      },
    });
    addFeedback(db, {
      id: "fb-long",
      reviewFindingId: "rf-long",
      signal: "noisy_style",
      note: "N".repeat(300),
    });
    addFinding(db, {
      id: "rf-emoji",
      updatedMs: 1500,
      original: {
        title: `${"a".repeat(PRIOR_FINDING_TITLE_MAX_CHARS - 1)}😀tail`,
      },
    });
    addFinding(db, {
      id: "rf-messy",
      updatedMs: 1000,
      original: {
        title: "Messy fields",
        filePath: "   ",
        lineStart: "10",
        lineEnd: -5,
        mergeClass: "unknown-class",
        category: 7,
      },
    });
    addFinding(db, {
      id: "rf-no-title",
      updatedMs: 500,
      original: { body: "no title here" },
    });
    addFinding(db, {
      id: "rf-string-json",
      updatedMs: 400,
      originalJson: JSON.stringify("plain string"),
    });

    const findings = await listPriorFindingsForPrompt(db, SCOPE);
    expect(findings).toHaveLength(3);
    expect(JSON.stringify(findings)).not.toContain("SECRET-BODY-CONTENT");

    const long = findings[0]!;
    expect(long.title).toBe("T".repeat(PRIOR_FINDING_TITLE_MAX_CHARS));
    expect(long.filePath).toBe("src/long.ts");
    expect(long.lineStart).toBe(2);
    expect(long.lineEnd).toBe(9);
    expect(long.mergeClass).toBe("nit");
    expect(long.category).toBe("style");
    expect(long.feedbackSignal).toBe("noisy_style");
    expect(long.feedbackNote).toBe("N".repeat(PRIOR_FINDING_NOTE_MAX_CHARS));
    expect(Object.prototype.hasOwnProperty.call(long, "body")).toBe(false);

    const emoji = findings[1]!;
    expect(emoji.title).toBe("a".repeat(PRIOR_FINDING_TITLE_MAX_CHARS - 1));

    const messy = findings[2]!;
    expect(messy).toEqual({ state: "open", title: "Messy fields" });
  });

  test("fails open with a warning when original_json is malformed", async () => {
    const { db } = seedFixture();
    addFinding(db, { id: "rf-bad-json", originalJson: "{not json" });
    addFinding(db, {
      id: "rf-fine",
      original: { title: "Should not leak" },
      updatedMs: 5000,
    });

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await listPriorFindingsForPrompt(db, SCOPE)).toEqual([]);
      expect(warn.mock.calls.length).toBeGreaterThan(0);
    } finally {
      warn.mockRestore();
    }
  });

  test("fails open when db.prepare throws", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const db = {
        prepare(): never {
          throw new Error("prepare failed");
        },
      };
      expect(await listPriorFindingsForPrompt(db, SCOPE)).toEqual([]);
      expect(warn.mock.calls.length).toBeGreaterThan(0);
    } finally {
      warn.mockRestore();
    }
  });

  test("fails open when statement all() rejects", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const statement = {
        bind: () => statement,
        all: async (): Promise<{ results: never[] }> => {
          throw new Error("all failed");
        },
      };
      const db = { prepare: () => statement };
      expect(await listPriorFindingsForPrompt(db, SCOPE)).toEqual([]);
      expect(warn.mock.calls.length).toBeGreaterThan(0);
    } finally {
      warn.mockRestore();
    }
  });
});
